package appdb

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/laenenai/flowdocs/apps/flowdoc-app/internal/appdb/sqlc"
)

type Person struct {
	ID, Label, Detail string
}

type Member struct {
	PersonID, Label, Detail, Role string
	AddedAt                       time.Time
}

type Command struct {
	ID, Label, Hint string
	Keywords        []string
	Template        string
}

type PdfDocument struct {
	ID        string
	Title     string
	CreatedAt time.Time
}

// PdfDocumentAccess distinguishes a missing PDF row from an existing PDF
// whose caller has no membership. Role is populated only for a member.
type PdfDocumentAccess struct {
	DocumentExists bool
	Member         bool
	Role           string
}

var (
	ErrNotOwner       = errors.New("caller is not the document owner")
	ErrNotMember      = errors.New("person is not a document member")
	ErrAlreadyMember  = errors.New("person is already a document member")
	ErrPersonNotFound = errors.New("person not found")
	ErrLastOwner      = errors.New("cannot remove the document owner")
	ErrMemberNotFound = errors.New("document member not found")
)

type Store interface {
	SearchPeople(ctx context.Context, query string, limit int32) ([]Person, error)
	BootstrapMembership(ctx context.Context, documentID string, caller Person) ([]Member, bool, error)
	ListMembers(ctx context.Context, documentID string) ([]Member, error)
	GetMemberRole(ctx context.Context, documentID, personID string) (string, bool, error)
	SearchMembers(ctx context.Context, documentID, query string, limit int32) ([]Person, error)
	AddMember(ctx context.Context, documentID, callerID, personID string) (Member, error)
	RemoveMember(ctx context.Context, documentID, callerID, personID string) error
	ListCommands(ctx context.Context) ([]Command, error)
	UpsertPerson(ctx context.Context, person Person) (Person, error)
}

// PdfDocumentStore owns standalone PDF metadata and its membership boundary.
// Keeping it narrow lets command/people test fakes remain independent.
type PdfDocumentStore interface {
	CreatePdfDocument(ctx context.Context, documentID, title string, creator Person) error
	ListPdfDocuments(ctx context.Context, personID string) ([]PdfDocument, error)
	GetPdfDocumentAccess(ctx context.Context, documentID, personID string) (PdfDocumentAccess, error)
}

type PostgresStore struct {
	pool    *pgxpool.Pool
	queries *sqlc.Queries
}

func NewStore(pool *pgxpool.Pool) *PostgresStore {
	return &PostgresStore{pool: pool, queries: sqlc.New(pool)}
}

var _ PdfDocumentStore = (*PostgresStore)(nil)

func (s *PostgresStore) SearchPeople(ctx context.Context, query string, limit int32) ([]Person, error) {
	rows, err := s.queries.SearchPeople(ctx, sqlc.SearchPeopleParams{Query: query, Limit: limit})
	if err != nil {
		return nil, fmt.Errorf("search people: %w", err)
	}
	people := make([]Person, 0, len(rows))
	for _, row := range rows {
		people = append(people, Person{ID: row.ID, Label: row.Label, Detail: row.Detail})
	}
	return people, nil
}

func (s *PostgresStore) BootstrapMembership(ctx context.Context, documentID string, caller Person) ([]Member, bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, false, fmt.Errorf("begin membership bootstrap: %w", err)
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	if err := lockDocument(ctx, tx, documentID); err != nil {
		return nil, false, err
	}
	if _, err := queries.UpsertPerson(ctx, sqlc.UpsertPersonParams{
		ID: caller.ID, Label: caller.Label, Detail: caller.Detail,
	}); err != nil {
		return nil, false, fmt.Errorf("upsert membership caller: %w", err)
	}
	count, err := queries.CountMembers(ctx, documentID)
	if err != nil {
		return nil, false, fmt.Errorf("count document members: %w", err)
	}
	if count == 0 {
		if err := queries.InsertMember(ctx, sqlc.InsertMemberParams{
			DocumentID: documentID,
			PersonID:   caller.ID,
			Role:       "owner",
			AddedBy:    pgtype.Text{String: caller.ID, Valid: true},
		}); err != nil {
			return nil, false, fmt.Errorf("insert document owner: %w", err)
		}
	}
	rows, err := queries.ListMembers(ctx, documentID)
	if err != nil {
		return nil, false, fmt.Errorf("list bootstrapped document members: %w", err)
	}
	members := membersFromRows(rows)
	canManage := false
	for _, member := range members {
		if member.PersonID == caller.ID && member.Role == "owner" {
			canManage = true
			break
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, false, fmt.Errorf("commit membership bootstrap: %w", err)
	}
	return members, canManage, nil
}

func (s *PostgresStore) ListMembers(ctx context.Context, documentID string) ([]Member, error) {
	rows, err := s.queries.ListMembers(ctx, documentID)
	if err != nil {
		return nil, fmt.Errorf("list document members: %w", err)
	}
	return membersFromRows(rows), nil
}

func (s *PostgresStore) GetMemberRole(ctx context.Context, documentID, personID string) (string, bool, error) {
	role, err := s.queries.GetMemberRole(ctx, sqlc.GetMemberRoleParams{DocumentID: documentID, PersonID: personID})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("get document member role: %w", err)
	}
	return role, true, nil
}

func (s *PostgresStore) SearchMembers(ctx context.Context, documentID, query string, limit int32) ([]Person, error) {
	rows, err := s.queries.SearchMembers(ctx, sqlc.SearchMembersParams{
		DocumentID: documentID,
		Query:      query,
		Limit:      limit,
	})
	if err != nil {
		return nil, fmt.Errorf("search document members: %w", err)
	}
	people := make([]Person, 0, len(rows))
	for _, row := range rows {
		people = append(people, Person{ID: row.ID, Label: row.Label, Detail: row.Detail})
	}
	return people, nil
}

func (s *PostgresStore) AddMember(ctx context.Context, documentID, callerID, personID string) (Member, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Member{}, fmt.Errorf("begin add member: %w", err)
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	if err := lockDocument(ctx, tx, documentID); err != nil {
		return Member{}, err
	}
	if err := requireOwner(ctx, queries, documentID, callerID); err != nil {
		return Member{}, err
	}
	if _, err := queries.GetPerson(ctx, personID); errors.Is(err, pgx.ErrNoRows) {
		return Member{}, ErrPersonNotFound
	} else if err != nil {
		return Member{}, fmt.Errorf("get new document member: %w", err)
	}
	if err := queries.InsertMember(ctx, sqlc.InsertMemberParams{
		DocumentID: documentID,
		PersonID:   personID,
		Role:       "member",
		AddedBy:    pgtype.Text{String: callerID, Valid: true},
	}); err != nil {
		if isUniqueViolation(err) {
			return Member{}, ErrAlreadyMember
		}
		return Member{}, fmt.Errorf("insert document member: %w", err)
	}
	rows, err := queries.ListMembers(ctx, documentID)
	if err != nil {
		return Member{}, fmt.Errorf("load added document member: %w", err)
	}
	for _, member := range membersFromRows(rows) {
		if member.PersonID == personID {
			if err := tx.Commit(ctx); err != nil {
				return Member{}, fmt.Errorf("commit add member: %w", err)
			}
			return member, nil
		}
	}
	return Member{}, fmt.Errorf("added member %q missing after insert: %w", personID, ErrMemberNotFound)
}

func (s *PostgresStore) RemoveMember(ctx context.Context, documentID, callerID, personID string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin remove member: %w", err)
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	if err := lockDocument(ctx, tx, documentID); err != nil {
		return err
	}
	if err := requireOwner(ctx, queries, documentID, callerID); err != nil {
		return err
	}
	role, err := queries.GetMemberRole(ctx, sqlc.GetMemberRoleParams{DocumentID: documentID, PersonID: personID})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrMemberNotFound
	}
	if err != nil {
		return fmt.Errorf("get member to remove: %w", err)
	}
	if role == "owner" {
		return ErrLastOwner
	}
	deleted, err := queries.DeleteMember(ctx, sqlc.DeleteMemberParams{DocumentID: documentID, PersonID: personID})
	if err != nil {
		return fmt.Errorf("delete document member: %w", err)
	}
	if deleted == 0 {
		return ErrMemberNotFound
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit remove member: %w", err)
	}
	return nil
}

func (s *PostgresStore) ListCommands(ctx context.Context) ([]Command, error) {
	rows, err := s.queries.ListEnabledCommands(ctx)
	if err != nil {
		return nil, fmt.Errorf("list commands: %w", err)
	}
	commands := make([]Command, 0, len(rows))
	for _, row := range rows {
		commands = append(commands, Command{
			ID: row.ID, Label: row.Label, Hint: row.Hint, Keywords: row.Keywords, Template: row.Template,
		})
	}
	return commands, nil
}

func (s *PostgresStore) UpsertPerson(ctx context.Context, person Person) (Person, error) {
	row, err := s.queries.UpsertPerson(ctx, sqlc.UpsertPersonParams{
		ID: person.ID, Label: person.Label, Detail: person.Detail,
	})
	if err != nil {
		return Person{}, fmt.Errorf("upsert person: %w", err)
	}
	return Person{ID: row.ID, Label: row.Label, Detail: row.Detail}, nil
}

// CreatePdfDocument records the creator, document, and sole owner in one
// transaction. Repeating the same Node create response is idempotent.
func (s *PostgresStore) CreatePdfDocument(ctx context.Context, documentID, title string, creator Person) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("begin pdf document creation: %w", err)
	}
	defer tx.Rollback(ctx)
	queries := s.queries.WithTx(tx)
	if _, err := queries.UpsertPerson(ctx, sqlc.UpsertPersonParams{
		ID: creator.ID, Label: creator.Label, Detail: creator.Detail,
	}); err != nil {
		return fmt.Errorf("upsert pdf document creator: %w", err)
	}
	if err := queries.InsertPdfDocument(ctx, sqlc.InsertPdfDocumentParams{
		DocumentID: documentID,
		Title:      title,
		CreatedBy:  pgtype.Text{String: creator.ID, Valid: true},
	}); err != nil {
		return fmt.Errorf("insert pdf document: %w", err)
	}
	if err := queries.InsertPdfDocumentOwner(ctx, sqlc.InsertPdfDocumentOwnerParams{
		DocumentID: documentID,
		PersonID:   creator.ID,
	}); err != nil {
		return fmt.Errorf("insert pdf document owner: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit pdf document creation: %w", err)
	}
	return nil
}

func (s *PostgresStore) ListPdfDocuments(ctx context.Context, personID string) ([]PdfDocument, error) {
	rows, err := s.queries.ListPdfDocuments(ctx, personID)
	if err != nil {
		return nil, fmt.Errorf("list pdf documents: %w", err)
	}
	documents := make([]PdfDocument, 0, len(rows))
	for _, row := range rows {
		documents = append(documents, PdfDocument{
			ID: row.DocumentID, Title: row.Title, CreatedAt: row.CreatedAt.Time,
		})
	}
	return documents, nil
}

func (s *PostgresStore) GetPdfDocumentAccess(ctx context.Context, documentID, personID string) (PdfDocumentAccess, error) {
	role, err := s.queries.GetPdfDocumentAccess(ctx, sqlc.GetPdfDocumentAccessParams{
		DocumentID: documentID, PersonID: personID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return PdfDocumentAccess{}, nil
	}
	if err != nil {
		return PdfDocumentAccess{}, fmt.Errorf("get pdf document access: %w", err)
	}
	return PdfDocumentAccess{DocumentExists: true, Member: role.Valid, Role: role.String}, nil
}

func lockDocument(ctx context.Context, tx pgx.Tx, documentID string) error {
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", documentID); err != nil {
		return fmt.Errorf("lock document membership: %w", err)
	}
	return nil
}

func requireOwner(ctx context.Context, queries *sqlc.Queries, documentID, callerID string) error {
	role, err := queries.GetMemberRole(ctx, sqlc.GetMemberRoleParams{DocumentID: documentID, PersonID: callerID})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotOwner
	}
	if err != nil {
		return fmt.Errorf("get caller membership: %w", err)
	}
	if role != "owner" {
		return ErrNotOwner
	}
	return nil
}

func membersFromRows(rows []sqlc.ListMembersRow) []Member {
	members := make([]Member, 0, len(rows))
	for _, row := range rows {
		members = append(members, Member{
			PersonID: row.PersonID,
			Label:    row.Label,
			Detail:   row.Detail,
			Role:     row.Role,
			AddedAt:  row.AddedAt.Time,
		})
	}
	return members
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}
