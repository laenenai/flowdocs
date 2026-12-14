package appdb

import (
	"context"
	"errors"
	"os"
	"reflect"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

const testDocumentID = "3f6b27dd-9db4-4a39-a60a-e2d4d1d2f252"

func TestStoreSearchPeople(t *testing.T) {
	store, pool := newTestStore(t)
	insertPerson(t, pool, "ada@flowdoc.local", "Ada Lovelace", "Legal advisor", 20)
	insertPerson(t, pool, "legal@flowdoc.local", "Legal Counsel", "Contracts", 30)
	insertPerson(t, pool, "finance@flowdoc.local", "Finance Reviewer", "Budgets", 40)

	people, err := store.SearchPeople(context.Background(), "legal", 10)
	if err != nil {
		t.Fatal(err)
	}
	assertPeople(t, people, []Person{
		{ID: "ada@flowdoc.local", Label: "Ada Lovelace", Detail: "Legal advisor"},
		{ID: "legal@flowdoc.local", Label: "Legal Counsel", Detail: "Contracts"},
	})

	people, err = store.SearchPeople(context.Background(), "legal", 1)
	if err != nil {
		t.Fatal(err)
	}
	assertPeople(t, people, []Person{
		{ID: "ada@flowdoc.local", Label: "Ada Lovelace", Detail: "Legal advisor"},
	})
}

func TestStoreBootstrapMembership(t *testing.T) {
	store, pool := newTestStore(t)
	insertPerson(t, pool, "owner@flowdoc.local", "Old Owner Name", "Seeded detail", 10)
	caller := Person{ID: "owner@flowdoc.local", Label: "Owner Name"}
	ctx := context.Background()

	members, canManage, err := store.BootstrapMembership(ctx, testDocumentID, caller)
	if err != nil {
		t.Fatal(err)
	}
	if !canManage {
		t.Fatal("first bootstrap canManage = false, want true")
	}
	assertMembers(t, members, []Member{{
		PersonID: caller.ID,
		Label:    "Owner Name",
		Detail:   "Seeded detail",
		Role:     "owner",
	}})
	if members[0].AddedAt.IsZero() {
		t.Fatal("owner AddedAt is zero")
	}

	members, canManage, err = store.BootstrapMembership(ctx, testDocumentID, caller)
	if err != nil {
		t.Fatal(err)
	}
	if !canManage || len(members) != 1 {
		t.Fatalf("repeated bootstrap returned %d members, canManage %v; want one owner, true", len(members), canManage)
	}

	members, canManage, err = store.BootstrapMembership(ctx, testDocumentID, Person{
		ID:    "visitor@flowdoc.local",
		Label: "Visitor",
	})
	if err != nil {
		t.Fatal(err)
	}
	if canManage {
		t.Fatal("second person's canManage = true, want false")
	}
	if len(members) != 1 || members[0].PersonID != caller.ID {
		t.Fatalf("second bootstrap changed members: %#v", members)
	}
	role, ok, err := store.GetMemberRole(ctx, testDocumentID, "visitor@flowdoc.local")
	if err != nil {
		t.Fatal(err)
	}
	if ok || role != "" {
		t.Fatalf("visitor role = %q, %v; want absent", role, ok)
	}
}

func TestStoreBootstrapMembershipConcurrentFirstOpeners(t *testing.T) {
	store, _ := newTestStore(t)
	ctx := context.Background()
	callers := []Person{
		{ID: "first@flowdoc.local", Label: "First Opener"},
		{ID: "second@flowdoc.local", Label: "Second Opener"},
	}
	type bootstrapResult struct {
		callerID  string
		canManage bool
		err       error
	}

	start := make(chan struct{})
	results := make(chan bootstrapResult, len(callers))
	for i := range callers {
		caller := callers[i]
		go func() {
			<-start
			_, canManage, err := store.BootstrapMembership(ctx, testDocumentID, caller)
			results <- bootstrapResult{callerID: caller.ID, canManage: canManage, err: err}
		}()
	}
	close(start)

	managerCount := 0
	managerID := ""
	for range callers {
		result := <-results
		if result.err != nil {
			t.Errorf("BootstrapMembership(%s): %v", result.callerID, result.err)
		}
		if result.canManage {
			managerCount++
			managerID = result.callerID
		}
	}
	if managerCount != 1 {
		t.Fatalf("canManage=true results = %d, want exactly one", managerCount)
	}

	members, err := store.ListMembers(ctx, testDocumentID)
	if err != nil {
		t.Fatal(err)
	}
	if len(members) != 1 {
		t.Fatalf("document members = %#v, want exactly one owner", members)
	}
	owner := members[0]
	if owner.Role != "owner" {
		t.Fatalf("sole member role = %q, want owner", owner.Role)
	}
	if owner.PersonID != callers[0].ID && owner.PersonID != callers[1].ID {
		t.Fatalf("owner = %q, want one of the concurrent callers", owner.PersonID)
	}
	if owner.PersonID != managerID {
		t.Fatalf("database owner = %q, canManage caller = %q; want the same winner", owner.PersonID, managerID)
	}
}

func TestStoreGetMemberRole(t *testing.T) {
	store, pool := newTestStore(t)
	ctx := context.Background()
	bootstrapOwner(t, store, pool)
	insertPerson(t, pool, "member@flowdoc.local", "Member", "Engineering", 20)
	if _, err := store.AddMember(ctx, testDocumentID, "owner@flowdoc.local", "member@flowdoc.local"); err != nil {
		t.Fatal(err)
	}

	for _, test := range []struct {
		name     string
		personID string
		wantRole string
		wantOK   bool
	}{
		{name: "owner", personID: "owner@flowdoc.local", wantRole: "owner", wantOK: true},
		{name: "member", personID: "member@flowdoc.local", wantRole: "member", wantOK: true},
		{name: "absent", personID: "absent@flowdoc.local"},
	} {
		t.Run(test.name, func(t *testing.T) {
			role, ok, err := store.GetMemberRole(ctx, testDocumentID, test.personID)
			if err != nil {
				t.Fatal(err)
			}
			if role != test.wantRole || ok != test.wantOK {
				t.Fatalf("GetMemberRole() = %q, %v; want %q, %v", role, ok, test.wantRole, test.wantOK)
			}
		})
	}
}

func TestStoreSearchMembers(t *testing.T) {
	store, pool := newTestStore(t)
	ctx := context.Background()
	bootstrapOwner(t, store, pool)
	insertPerson(t, pool, "member@flowdoc.local", "Member", "Legal member", 20)
	insertPerson(t, pool, "outsider@flowdoc.local", "Outsider", "Legal outsider", 30)
	if _, err := store.AddMember(ctx, testDocumentID, "owner@flowdoc.local", "member@flowdoc.local"); err != nil {
		t.Fatal(err)
	}

	people, err := store.SearchMembers(ctx, testDocumentID, "legal", 10)
	if err != nil {
		t.Fatal(err)
	}
	assertPeople(t, people, []Person{
		{ID: "member@flowdoc.local", Label: "Member", Detail: "Legal member"},
	})

	people, err = store.SearchMembers(ctx, testDocumentID, "", 10)
	if err != nil {
		t.Fatal(err)
	}
	assertPeople(t, people, []Person{
		{ID: "owner@flowdoc.local", Label: "Owner", Detail: "Management"},
		{ID: "member@flowdoc.local", Label: "Member", Detail: "Legal member"},
	})
}

func TestStoreAddMember(t *testing.T) {
	store, pool := newTestStore(t)
	ctx := context.Background()
	bootstrapOwner(t, store, pool)
	insertPerson(t, pool, "member@flowdoc.local", "Member", "Engineering", 20)
	insertPerson(t, pool, "other@flowdoc.local", "Other", "Product", 30)

	member, err := store.AddMember(ctx, testDocumentID, "owner@flowdoc.local", "member@flowdoc.local")
	if err != nil {
		t.Fatal(err)
	}
	if member.PersonID != "member@flowdoc.local" || member.Label != "Member" || member.Detail != "Engineering" || member.Role != "member" {
		t.Fatalf("AddMember() = %#v", member)
	}
	if member.AddedAt.IsZero() {
		t.Fatal("added member AddedAt is zero")
	}

	_, err = store.AddMember(ctx, testDocumentID, "owner@flowdoc.local", "member@flowdoc.local")
	requireErrorIs(t, err, ErrAlreadyMember)
	_, err = store.AddMember(ctx, testDocumentID, "owner@flowdoc.local", "unknown@flowdoc.local")
	requireErrorIs(t, err, ErrPersonNotFound)
	_, err = store.AddMember(ctx, testDocumentID, "member@flowdoc.local", "other@flowdoc.local")
	requireErrorIs(t, err, ErrNotOwner)

	members, err := store.ListMembers(ctx, testDocumentID)
	if err != nil {
		t.Fatal(err)
	}
	assertMembers(t, members, []Member{
		{PersonID: "owner@flowdoc.local", Label: "Owner", Detail: "Management", Role: "owner"},
		{PersonID: "member@flowdoc.local", Label: "Member", Detail: "Engineering", Role: "member"},
	})
}

func TestStoreRemoveMember(t *testing.T) {
	store, pool := newTestStore(t)
	ctx := context.Background()
	bootstrapOwner(t, store, pool)
	insertPerson(t, pool, "member@flowdoc.local", "Member", "Engineering", 20)
	insertPerson(t, pool, "other@flowdoc.local", "Other", "Product", 30)
	for _, personID := range []string{"member@flowdoc.local", "other@flowdoc.local"} {
		if _, err := store.AddMember(ctx, testDocumentID, "owner@flowdoc.local", personID); err != nil {
			t.Fatal(err)
		}
	}

	err := store.RemoveMember(ctx, testDocumentID, "member@flowdoc.local", "other@flowdoc.local")
	requireErrorIs(t, err, ErrNotOwner)
	err = store.RemoveMember(ctx, testDocumentID, "owner@flowdoc.local", "owner@flowdoc.local")
	requireErrorIs(t, err, ErrLastOwner)
	err = store.RemoveMember(ctx, testDocumentID, "owner@flowdoc.local", "absent@flowdoc.local")
	requireErrorIs(t, err, ErrMemberNotFound)

	if err := store.RemoveMember(ctx, testDocumentID, "owner@flowdoc.local", "member@flowdoc.local"); err != nil {
		t.Fatal(err)
	}
	role, ok, err := store.GetMemberRole(ctx, testDocumentID, "member@flowdoc.local")
	if err != nil {
		t.Fatal(err)
	}
	if ok || role != "" {
		t.Fatalf("removed member role = %q, %v; want absent", role, ok)
	}
}

func TestStoreListCommands(t *testing.T) {
	store, pool := newTestStore(t)
	insertCommand(t, pool, "disabled", "Disabled", "Hidden", []string{"hidden"}, "disabled", 1, false)
	insertCommand(t, pool, "insert-user", "Insert user", "Current user", []string{"user", "name"}, "{{user}}", 20, true)
	insertCommand(t, pool, "insert-date", "Insert date", "Today", []string{"date", "today"}, "{{today}}", 10, true)

	commands, err := store.ListCommands(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	want := []Command{
		{ID: "insert-date", Label: "Insert date", Hint: "Today", Keywords: []string{"date", "today"}, Template: "{{today}}"},
		{ID: "insert-user", Label: "Insert user", Hint: "Current user", Keywords: []string{"user", "name"}, Template: "{{user}}"},
	}
	if !reflect.DeepEqual(commands, want) {
		t.Fatalf("ListCommands() = %#v, want %#v", commands, want)
	}
}

func TestStoreUpsertPerson(t *testing.T) {
	store, pool := newTestStore(t)
	ctx := context.Background()
	insertPerson(t, pool, "ada@flowdoc.local", "Ada Lovelace", "Seeded detail", 10)

	person, err := store.UpsertPerson(ctx, Person{ID: "ada@flowdoc.local", Label: "Ada Updated"})
	if err != nil {
		t.Fatal(err)
	}
	assertPerson(t, person, Person{ID: "ada@flowdoc.local", Label: "Ada Updated", Detail: "Seeded detail"})

	person, err = store.UpsertPerson(ctx, Person{ID: "new@flowdoc.local", Label: "New Person", Detail: "Research"})
	if err != nil {
		t.Fatal(err)
	}
	assertPerson(t, person, Person{ID: "new@flowdoc.local", Label: "New Person", Detail: "Research"})

	people, err := store.SearchPeople(ctx, "", 10)
	if err != nil {
		t.Fatal(err)
	}
	assertPeople(t, people, []Person{
		{ID: "new@flowdoc.local", Label: "New Person", Detail: "Research"},
		{ID: "ada@flowdoc.local", Label: "Ada Updated", Detail: "Seeded detail"},
	})
}

func TestStorePdfDocumentLifecycle(t *testing.T) {
	store, pool := newTestStore(t)
	pdfStore, ok := store.(PdfDocumentStore)
	if !ok {
		t.Fatal("store does not implement PdfDocumentStore")
	}
	ctx := context.Background()
	creator := Person{ID: "owner@flowdoc.local", Label: "Owner"}
	if err := pdfStore.CreatePdfDocument(ctx, testDocumentID, "First title", creator); err != nil {
		t.Fatal(err)
	}
	if err := pdfStore.CreatePdfDocument(ctx, testDocumentID, "Duplicate title", creator); err != nil {
		t.Fatalf("duplicate create: %v", err)
	}

	access, err := pdfStore.GetPdfDocumentAccess(ctx, testDocumentID, creator.ID)
	if err != nil || !access.DocumentExists || !access.Member || access.Role != "owner" {
		t.Fatalf("GetPdfDocumentAccess() = %+v, %v; want existing owner membership, nil", access, err)
	}
	var memberCount int
	if err := pool.QueryRow(ctx, "SELECT count(*) FROM document_members WHERE document_id = $1", testDocumentID).Scan(&memberCount); err != nil {
		t.Fatal(err)
	}
	if memberCount != 1 {
		t.Errorf("owner membership count = %d, want 1 after duplicate create", memberCount)
	}

	secondDocumentID := "3f6b27dd-9db4-4a39-a60a-e2d4d1d2f253"
	if err := pdfStore.CreatePdfDocument(ctx, secondDocumentID, "Newest", creator); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "UPDATE pdf_documents SET created_at = $1 WHERE document_id = $2", "2026-12-09T10:00:00Z", testDocumentID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, "UPDATE pdf_documents SET created_at = $1 WHERE document_id = $2", "2026-12-09T11:00:00Z", secondDocumentID); err != nil {
		t.Fatal(err)
	}
	documents, err := pdfStore.ListPdfDocuments(ctx, creator.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(documents) != 2 || documents[0].ID != secondDocumentID || documents[0].Title != "Newest" || documents[1].ID != testDocumentID || documents[1].Title != "First title" {
		t.Errorf("ListPdfDocuments() = %#v, want newest first and the original title after duplicate create", documents)
	}
	documents, err = pdfStore.ListPdfDocuments(ctx, "outsider@flowdoc.local")
	if err != nil {
		t.Fatal(err)
	}
	if len(documents) != 0 {
		t.Errorf("outsider documents = %#v, want none", documents)
	}
	access, err = pdfStore.GetPdfDocumentAccess(ctx, secondDocumentID, "outsider@flowdoc.local")
	if err != nil || !access.DocumentExists || access.Member || access.Role != "" {
		t.Errorf("outsider access = %+v, %v; want existing document without membership", access, err)
	}
	access, err = pdfStore.GetPdfDocumentAccess(ctx, "3f6b27dd-9db4-4a39-a60a-e2d4d1d2f254", creator.ID)
	if err != nil || access.DocumentExists || access.Member || access.Role != "" {
		t.Errorf("unknown document access = %+v, %v; want a local miss without error", access, err)
	}
}

func TestStoreCreatePdfDocumentRollsBackPersonAndDocumentOnFailure(t *testing.T) {
	store, _ := newTestStore(t)
	pdfStore := store.(PdfDocumentStore)
	creator := Person{ID: "invalid@flowdoc.local", Label: ""}
	err := pdfStore.CreatePdfDocument(context.Background(), testDocumentID, "Title", creator)
	if err == nil {
		t.Fatal("CreatePdfDocument() error = nil, want invalid person failure")
	}
	documents, listErr := pdfStore.ListPdfDocuments(context.Background(), creator.ID)
	if listErr != nil {
		t.Fatal(listErr)
	}
	if len(documents) != 0 {
		t.Errorf("documents after rollback = %#v, want none", documents)
	}
}

func newTestStore(t *testing.T) (Store, *pgxpool.Pool) {
	t.Helper()
	databaseURL := os.Getenv("APP_TEST_DATABASE_URL")
	if databaseURL == "" {
		t.Skip("APP_TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	if err := Migrate(ctx, databaseURL); err != nil {
		t.Fatal(err)
	}
	pool, err := Open(ctx, databaseURL, 4)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	if _, err := pool.Exec(ctx, "TRUNCATE pdf_documents, document_members, commands, people"); err != nil {
		t.Fatal(err)
	}
	return NewStore(pool), pool
}

func bootstrapOwner(t *testing.T, store Store, pool *pgxpool.Pool) {
	t.Helper()
	insertPerson(t, pool, "owner@flowdoc.local", "Owner", "Management", 10)
	_, canManage, err := store.BootstrapMembership(context.Background(), testDocumentID, Person{
		ID:    "owner@flowdoc.local",
		Label: "Owner",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !canManage {
		t.Fatal("bootstrap owner canManage = false")
	}
}

func insertPerson(t *testing.T, pool *pgxpool.Pool, id, label, detail string, sortOrder int32) {
	t.Helper()
	_, err := pool.Exec(context.Background(), `
		INSERT INTO people (id, label, detail, sort_order)
		VALUES ($1, $2, $3, $4)
	`, id, label, detail, sortOrder)
	if err != nil {
		t.Fatal(err)
	}
}

func insertCommand(t *testing.T, pool *pgxpool.Pool, id, label, hint string, keywords []string, template string, sortOrder int32, enabled bool) {
	t.Helper()
	_, err := pool.Exec(context.Background(), `
		INSERT INTO commands (id, label, hint, keywords, kind, template, sort_order, enabled)
		VALUES ($1, $2, $3, $4, 'insert_text', $5, $6, $7)
	`, id, label, hint, keywords, template, sortOrder, enabled)
	if err != nil {
		t.Fatal(err)
	}
}

func assertPeople(t *testing.T, got, want []Person) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("people = %#v, want %#v", got, want)
	}
}

func assertPerson(t *testing.T, got, want Person) {
	t.Helper()
	if got != want {
		t.Fatalf("person = %#v, want %#v", got, want)
	}
}

func assertMembers(t *testing.T, got, want []Member) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("members = %#v, want %#v", got, want)
	}
	for i := range want {
		if got[i].PersonID != want[i].PersonID || got[i].Label != want[i].Label || got[i].Detail != want[i].Detail || got[i].Role != want[i].Role {
			t.Fatalf("member %d = %#v, want %#v", i, got[i], want[i])
		}
	}
}

func requireErrorIs(t *testing.T, err, target error) {
	t.Helper()
	if !errors.Is(err, target) {
		t.Fatalf("error = %v, want errors.Is(_, %v)", err, target)
	}
}
