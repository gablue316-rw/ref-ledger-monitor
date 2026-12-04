package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"log"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/bson/primitive"
	"go.mongodb.org/mongo-driver/mongo"
	"go.mongodb.org/mongo-driver/mongo/options"
)

type faqInput struct {
	Question string   `json:"question" bson:"question"`
	Answer   string   `json:"answer" bson:"answer"`
	Keywords []string `json:"keywords" bson:"keywords"`
}

func (input *faqInput) normalize() error {
	input.Question = strings.Join(strings.Fields(input.Question), " ")
	input.Answer = strings.TrimSpace(input.Answer)
	if n := utf8.RuneCountInString(input.Question); n < 1 || n > 200 {
		return errors.New("Enter a question of up to 200 characters.")
	}
	if n := utf8.RuneCountInString(input.Answer); n < 1 || n > 3000 {
		return errors.New("Enter an answer of up to 3,000 characters.")
	}
	if len(input.Keywords) > 20 {
		return errors.New("Enter at most 20 keywords.")
	}
	keywords := make([]string, 0, len(input.Keywords))
	seen := make(map[string]bool)
	for _, keyword := range input.Keywords {
		keyword = strings.Join(strings.Fields(keyword), " ")
		if utf8.RuneCountInString(keyword) > 60 {
			return errors.New("Each keyword must be 60 characters or fewer.")
		}
		key := strings.ToLower(keyword)
		if key != "" && !seen[key] {
			keywords = append(keywords, keyword)
			seen[key] = true
		}
	}
	input.Keywords = keywords
	return nil
}

func (app *Application) adminFAQCreate(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		adminUsersError(w, http.StatusMethodNotAllowed, "Method not allowed.")
		return
	}
	var input faqInput
	if !decodeAdminJSON(w, r, &input) {
		return
	}
	if err := input.normalize(); err != nil {
		adminUsersError(w, http.StatusBadRequest, err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	collection := app.db.Collection("refLedgerFAQ")
	// Older entries have hand-assigned IDs. Match their questions before inserting.
	pattern := "^" + regexp.QuoteMeta(input.Question) + "$"
	err := collection.FindOne(ctx, bson.M{"question": primitive.Regex{Pattern: pattern, Options: "i"}},
		options.FindOne().SetProjection(bson.M{"_id": 1})).Err()
	if err == nil {
		adminUsersError(w, http.StatusConflict, "An FAQ with this question already exists.")
		return
	}
	if !errors.Is(err, mongo.ErrNoDocuments) {
		log.Print("FAQ publish failed during duplicate check")
		adminUsersError(w, http.StatusInternalServerError, "Unable to check the FAQ collection.")
		return
	}

	// The built-in unique _id index protects against concurrent submits and retries.
	hash := sha256.Sum256([]byte(strings.ToLower(input.Question)))
	id := "faq-" + hex.EncodeToString(hash[:])
	_, err = collection.InsertOne(ctx, bson.M{
		"_id": id, "question": input.Question, "answer": input.Answer,
		"keywords": input.Keywords, "published": true,
	})
	if mongo.IsDuplicateKeyError(err) {
		adminUsersError(w, http.StatusConflict, "An FAQ with this question already exists.")
		return
	}
	if err != nil {
		log.Print("FAQ publish failed during insert")
		adminUsersError(w, http.StatusInternalServerError, "Unable to publish the FAQ.")
		return
	}
	log.Printf("FAQ published: id=%s", id)
	writeJSON(w, http.StatusCreated, bson.M{"id": id, "message": "FAQ published."})
}
