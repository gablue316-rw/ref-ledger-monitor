package main

import (
	"encoding/json"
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

func TestAdminFAQListAndMutations(t *testing.T) {
	mt := mtest.New(t, mtest.NewOptions().ClientType(mtest.Mock))
	record := bson.D{
		{Key: "_id", Value: "seed-entry"}, {Key: "question", Value: "Original question"},
		{Key: "answer", Value: "Original answer"}, {Key: "keywords", Value: bson.A{"games"}},
		{Key: "published", Value: true},
	}
	raw, err := bson.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	version := adminRecordVersion(raw)
	mt.Run("lists seed entries and version", func(mt *mtest.T) {
		app := &Application{db: mt.DB}
		mt.AddMockResponses(cursor(mt.DB.Name()+".refLedgerFAQ", record))
		w := httptest.NewRecorder()
		app.adminFAQs(w, adminRequest(http.MethodGet, "/api/admin/faq", ""))
		var list []faqRecord
		if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &list) != nil ||
			len(list) != 1 || list[0].ID != "seed-entry" || list[0].Version != version ||
			list[0].Question != "Original question" || list[0].Answer != "Original answer" || !list[0].Published {
			mt.Fatalf("unexpected list %d: %s", w.Code, w.Body.String())
		}
	})
	for _, method := range []string{http.MethodPut, http.MethodDelete} {
		mt.Run(method+" uses the original version", func(mt *mtest.T) {
			app := &Application{db: mt.DB}
			mt.AddMockResponses(cursor(mt.DB.Name()+".refLedgerFAQ", record))
			if method == http.MethodPut {
				mt.AddMockResponses(cursor(mt.DB.Name() + ".refLedgerFAQ"))
			}
			mt.AddMockResponses(mtest.CreateSuccessResponse(bson.E{Key: "n", Value: 1}, bson.E{Key: "nModified", Value: 1}))
			request := adminRequest(method, "/api/admin/faq/seed-entry", `{"question":"Updated question","answer":"Updated answer","keywords":[]}`)
			request.SetPathValue("id", "seed-entry")
			request.Header.Set("If-Match", version)
			w := httptest.NewRecorder()
			app.adminFAQRecord(w, request)
			if w.Code != http.StatusOK {
				mt.Fatalf("unexpected status %d: %s", w.Code, w.Body.String())
			}
		})
	}
	mt.Run("stale delete leaves article in place", func(mt *mtest.T) {
		app := &Application{db: mt.DB}
		mt.AddMockResponses(cursor(mt.DB.Name()+".refLedgerFAQ", record))
		request := adminRequest(http.MethodDelete, "/api/admin/faq/seed-entry", "")
		request.SetPathValue("id", "seed-entry")
		request.Header.Set("If-Match", "stale")
		w := httptest.NewRecorder()
		app.adminFAQRecord(w, request)
		if w.Code != http.StatusConflict {
			mt.Fatalf("unexpected status %d: %s", w.Code, w.Body.String())
		}
		for _, event := range mt.GetAllStartedEvents() {
			if event.CommandName == "delete" {
				mt.Fatal("stale delete was sent to MongoDB")
			}
		}
	})
}
