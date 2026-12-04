package main

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo/integration/mtest"
)

func TestAdminFAQCreate(t *testing.T) {
	mt := mtest.New(t, mtest.NewOptions().ClientType(mtest.Mock))
	const payload = `{"question":"  How   do I add a game? ","answer":" Open Games. ","keywords":[" Games ","games",""]}`
	mt.Run("publishes a searchable article", func(mt *mtest.T) {
		app := &Application{db: mt.DB}
		mt.AddMockResponses(cursor(mt.DB.Name()+".refLedgerFAQ"), mtest.CreateSuccessResponse(bson.E{Key: "n", Value: 1}))
		w := httptest.NewRecorder()
		app.adminFAQCreate(w, adminRequest(http.MethodPost, "/api/admin/faq", payload))
		if w.Code != http.StatusCreated {
			mt.Fatalf("publish status %d: %s", w.Code, w.Body.String())
		}
		var inserted bson.Raw
		for _, event := range mt.GetAllStartedEvents() {
			if event.CommandName == "insert" {
				if event.Command.Lookup("insert").StringValue() != "refLedgerFAQ" {
					mt.Fatal("FAQ was written to the wrong collection")
				}
				inserted = event.Command.Lookup("documents").Array().Index(0).Value().Document()
			}
		}
		if inserted == nil || !inserted.Lookup("published").Boolean() ||
			inserted.Lookup("question").StringValue() != "How do I add a game?" ||
			inserted.Lookup("answer").StringValue() != "Open Games." {
			mt.Fatalf("unexpected article: %v", inserted)
		}
		keywords, err := inserted.Lookup("keywords").Array().Values()
		if err != nil || len(keywords) != 1 || keywords[0].StringValue() != "Games" {
			mt.Fatalf("unexpected keywords: %v, %v", keywords, err)
		}
	})
	mt.Run("rejects duplicate existing question", func(mt *mtest.T) {
		app := &Application{db: mt.DB}
		mt.AddMockResponses(cursor(mt.DB.Name()+".refLedgerFAQ", bson.D{{Key: "_id", Value: "starter-article"}}))
		w := httptest.NewRecorder()
		app.adminFAQCreate(w, adminRequest(http.MethodPost, "/api/admin/faq", payload))
		if w.Code != http.StatusConflict {
			mt.Fatalf("duplicate status %d: %s", w.Code, w.Body.String())
		}
	})
}
