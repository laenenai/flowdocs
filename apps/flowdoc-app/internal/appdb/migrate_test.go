package appdb

import (
	"context"
	"database/sql"
	"io/fs"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/pressly/goose/v3"
)

func TestMigrateRoundTrip(t *testing.T) {
	url := os.Getenv("APP_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("APP_TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	dropAppSchema(t, url)
	if err := Migrate(ctx, url); err != nil {
		t.Fatal(err)
	}
	assertTables(t, url, "people", "pdf_documents", "document_members", "commands", "goose_db_version")
	assertSeededPeople(t, url, 6)
	if err := Migrate(ctx, url); err != nil {
		t.Fatal(err)
	}

	insertSeededDocumentMember(t, url)
	migrateDownToZero(t, url)
	assertTablesMissing(t, url, "people", "pdf_documents", "document_members", "commands")

	if err := Migrate(ctx, url); err != nil {
		t.Fatal(err)
	}
	assertTables(t, url, "people", "pdf_documents", "document_members", "commands", "goose_db_version")
	assertSeededPeople(t, url, 6)
}

func insertSeededDocumentMember(t *testing.T, url string) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, `
		INSERT INTO document_members (document_id, person_id, role, added_by)
		VALUES ('00000000-0000-0000-0000-000000000001', 'demo@flowdoc.local', 'owner', 'demo@flowdoc.local')
	`); err != nil {
		t.Fatal(err)
	}
}

func migrateDownToZero(t *testing.T, url string) {
	t.Helper()
	db, err := sql.Open("pgx", url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	migrations, err := fs.Sub(migrationsFS, "migrations")
	if err != nil {
		t.Fatal(err)
	}
	provider, err := goose.NewProvider(goose.DialectPostgres, db, migrations)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(context.Background(), 0); err != nil {
		t.Fatal(err)
	}
}

func dropAppSchema(t *testing.T, url string) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	if _, err := conn.Exec(ctx, "DROP SCHEMA public CASCADE; CREATE SCHEMA public"); err != nil {
		t.Fatal(err)
	}
}

func assertTables(t *testing.T, url string, tables ...string) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	for _, table := range tables {
		var exists bool
		if err := conn.QueryRow(ctx, `SELECT EXISTS (
			SELECT 1 FROM information_schema.tables
			WHERE table_schema = 'public' AND table_name = $1
		)`, table).Scan(&exists); err != nil {
			t.Fatal(err)
		}
		if !exists {
			t.Errorf("expected table %q to exist", table)
		}
	}
}

func assertTablesMissing(t *testing.T, url string, tables ...string) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	for _, table := range tables {
		var exists bool
		if err := conn.QueryRow(ctx, `SELECT EXISTS (
			SELECT 1 FROM information_schema.tables
			WHERE table_schema = 'public' AND table_name = $1
		)`, table).Scan(&exists); err != nil {
			t.Fatal(err)
		}
		if exists {
			t.Errorf("expected table %q to be absent", table)
		}
	}
}

func assertSeededPeople(t *testing.T, url string, want int) {
	t.Helper()
	ctx := context.Background()
	conn, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(ctx)
	var got int
	if err := conn.QueryRow(ctx, "SELECT count(*) FROM people").Scan(&got); err != nil {
		t.Fatal(err)
	}
	if got != want {
		t.Errorf("seeded people count = %d, want %d", got, want)
	}
}
