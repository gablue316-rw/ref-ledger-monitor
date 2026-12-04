package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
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

const faqCollectionName = "refLedgerFAQ"

type FAQInput struct {
	Question string   `json:"question" bson:"question"`
	Answer   string   `json:"answer" bson:"answer"`
	Keywords []string `json:"keywords" bson:"keywords"`
}

func (input *FAQInput) normalize() error {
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

type faqRecord struct {
	FAQInput  `bson:",inline"`
	ID        string `json:"id" bson:"_id"`
	Published bool   `json:"published" bson:"published"`
	Version   string `json:"version" bson:"-"`
}

func (app *Application) adminFAQs(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		app.adminFAQCreate(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET, POST")
		adminUsersError(w, http.StatusMethodNotAllowed, "Method not allowed.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	coll := app.db.Collection(faqCollectionName)
	cursor, err := coll.Find(ctx, bson.M{}, options.Find().SetSort(bson.D{{Key: "question", Value: 1}, {Key: "_id", Value: 1}}))
	if err != nil {
		adminUsersError(w, http.StatusInternalServerError, "Unable to load FAQs.")
		return
	}
	defer cursor.Close(ctx)
	records := make([]faqRecord, 0)
	for cursor.Next(ctx) {
		var record faqRecord
		if err := cursor.Decode(&record); err != nil {
			adminUsersError(w, http.StatusInternalServerError, "Unable to read FAQs.")
			return
		}
		record.Version = adminRecordVersion(cursor.Current)
		records = append(records, record)
	}
	if cursor.Err() != nil {
		adminUsersError(w, http.StatusInternalServerError, "Unable to read FAQs.")
		return
	}
	writeJSON(w, http.StatusOK, records)
}

func faqDuplicate(ctx context.Context, coll *mongo.Collection, question, excludedID string) (bool, error) {
	// Older entries have hand-assigned IDs. Match their questions before writing.
	pattern := "^" + regexp.QuoteMeta(question) + "$"
	filter := bson.M{"question": primitive.Regex{Pattern: pattern, Options: "i"}}
	if excludedID != "" {
		filter["_id"] = bson.M{"$ne": excludedID}
	}
	err := coll.FindOne(ctx, filter, options.FindOne().SetProjection(bson.M{"_id": 1})).Err()
	if errors.Is(err, mongo.ErrNoDocuments) {
		return false, nil
	}
	return err == nil, err
}

func (app *Application) adminFAQCreate(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		adminUsersError(w, http.StatusMethodNotAllowed, "Method not allowed.")
		return
	}
	var input FAQInput
	if !decodeAdminJSON(w, r, &input) {
		return
	}
	if err := input.normalize(); err != nil {
		adminUsersError(w, http.StatusBadRequest, err.Error())
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	collection := app.db.Collection(faqCollectionName)
	duplicate, err := faqDuplicate(ctx, collection, input.Question, "")
	if err != nil {
		log.Print("FAQ publish failed during duplicate check")
		adminUsersError(w, http.StatusInternalServerError, "Unable to check the FAQ collection.")
		return
	}
	if duplicate {
		adminUsersError(w, http.StatusConflict, "An FAQ with this question already exists.")
		return
	}

	// The built-in unique _id index protects against concurrent submits and retries.
	hash := sha256.Sum256([]byte(strings.ToLower(input.Question)))
	baseID := "faq-" + hex.EncodeToString(hash[:])
	id := baseID
	for attempt := 1; ; attempt++ {
		_, err = collection.InsertOne(ctx, bson.M{
			"_id": id, "question": input.Question, "answer": input.Answer,
			"keywords": input.Keywords, "published": true,
		})
		if !mongo.IsDuplicateKeyError(err) {
			break
		}
		var existing FAQInput
		findErr := collection.FindOne(ctx, bson.M{"_id": id}).Decode(&existing)
		if findErr != nil {
			if errors.Is(findErr, mongo.ErrNoDocuments) {
				adminUsersError(w, http.StatusConflict, "An FAQ was changed while publishing. Refresh and try again.")
				return
			}
			err = findErr
			break
		}
		if strings.EqualFold(existing.Question, input.Question) {
			adminUsersError(w, http.StatusConflict, "An FAQ with this question already exists.")
			return
		}
		// Renaming an article does not change its ID. Its old question may be reused.
		id = fmt.Sprintf("%s-%d", baseID, attempt)
	}

	if err != nil {
		log.Print("FAQ publish failed during insert")
		adminUsersError(w, http.StatusInternalServerError, "Unable to publish the FAQ.")
		return
	}
	log.Printf("FAQ published: id=%s", id)
	writeJSON(w, http.StatusCreated, bson.M{"id": id, "message": "FAQ published."})
}

func (app *Application) adminFAQRecord(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPut && r.Method != http.MethodDelete {
		w.Header().Set("Allow", "PUT, DELETE")
		adminUsersError(w, http.StatusMethodNotAllowed, "Method not allowed.")
		return
	}
	version, ok := adminRequireVersion(w, r)
	if !ok {
		return
	}

	id := r.PathValue("id")
	var input FAQInput
	if r.Method == http.MethodPut {
		if !decodeAdminJSON(w, r, &input) {
			return
		}
		if err := input.normalize(); err != nil {
			adminUsersError(w, http.StatusBadRequest, err.Error())
			return
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	coll := app.db.Collection(faqCollectionName)
	filter, err := adminConditionalFilter(ctx, coll, bson.M{"_id": id}, version)
	if adminConflict(w, err) {
		return
	}
	if err != nil {
		adminUsersError(w, http.StatusInternalServerError, "Unable to verify the FAQ.")
		return
	}
	var matched int64
	message := "FAQ updated."
	if r.Method == http.MethodDelete {
		message = "FAQ deleted."
		var result *mongo.DeleteResult
		result, err = coll.DeleteOne(ctx, filter)
		if err == nil {
			matched = result.DeletedCount
		}
	} else {
		duplicate, checkErr := faqDuplicate(ctx, coll, input.Question, id)
		if checkErr != nil {
			adminUsersError(w, http.StatusInternalServerError, "Unable to check the FAQ collection.")
			return
		}
		if duplicate {
			adminUsersError(w, http.StatusConflict, "An FAQ with this question already exists.")
			return
		}
		var result *mongo.UpdateResult
		result, err = coll.UpdateOne(ctx, filter, bson.M{"$set": input})
		if err == nil {
			matched = result.MatchedCount
		}
	}
	if err != nil {
		adminUsersError(w, http.StatusInternalServerError, "Unable to save the FAQ change.")
		return
	}
	if matched == 0 {
		adminConflict(w, errAdminConflict)
		return
	}
	log.Printf("FAQ changed: method=%s id=%q", r.Method, id)
	writeJSON(w, http.StatusOK, bson.M{"id": id, "message": message})
}
