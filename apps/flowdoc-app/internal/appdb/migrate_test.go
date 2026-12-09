package appdb

import (
	"context"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"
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
	assertTables(t, url, "people", "document_members", "commands", "goose_db_version")
	assertSeededPeople(t, url, 6)
	if err := Migrate(ctx, url); err != nil {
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
