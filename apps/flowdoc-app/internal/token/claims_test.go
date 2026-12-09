package token

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// testTreeID is a version-4 UUID the FlowDoc API accepts.
const testTreeID = "123e4567-e89b-42d3-a456-426614174000"

func TestClaimsCarryTreeGrantsAndNoTemplateRoles(t *testing.T) {
	claims := Claims{TreeGrants: []TreeGrant{{
		TreeID: testTreeID, Bucket: "default", Prefix: "", Role: RoleEditor,
	}}}
	encoded, err := json.Marshal(claims)
	if err != nil {
		t.Fatalf("json.Marshal error = %v, want nil", err)
	}
	if strings.Contains(string(encoded), "templateRoles") {
		t.Fatal("templateRoles must be gone")
	}
	if !strings.Contains(string(encoded), "treeGrants") {
		t.Fatal("treeGrants must be present")
	}
	if !strings.Contains(string(encoded), `"treeId":"`+testTreeID+`"`) {
		t.Errorf("treeGrants payload = %s, want the canonical treeId key", encoded)
	}
}

func TestClaimsOmitAbsentTreeGrants(t *testing.T) {
	encoded, err := json.Marshal(Claims{})
	if err != nil {
		t.Fatalf("json.Marshal error = %v, want nil", err)
	}
	if strings.Contains(string(encoded), "treeGrants") {
		t.Errorf("payload = %s, want treeGrants omitted", encoded)
	}
}

func TestValidateScopeAcceptsAValidTreeGrant(t *testing.T) {
	scope, err := validateScope(Scope{
		Bucket: "default",
		Role:   RoleOwner,
		TreeGrants: []TreeGrant{{
			TreeID: testTreeID, Bucket: "default", Prefix: "", Role: RoleOwner,
		}},
	})
	if err != nil {
		t.Fatalf("validateScope error = %v, want nil", err)
	}
	if len(scope.TreeGrants) != 1 || scope.TreeGrants[0].TreeID != testTreeID {
		t.Errorf("scope.TreeGrants = %+v, want the valid grant", scope.TreeGrants)
	}
}

func TestValidateScopeRejectsInvalidTreeGrants(t *testing.T) {
	valid := TreeGrant{TreeID: testTreeID, Bucket: "default", Prefix: "", Role: RoleEditor}
	eight := make([]TreeGrant, 0, 9)
	for i := 0; i < 8; i++ {
		grant := valid
		grant.TreeID = strings.Replace(testTreeID, "123e4567", fmt.Sprintf("%08x", i), 1)
		eight = append(eight, grant)
	}
	tooMany := append(append([]TreeGrant{}, eight...), valid)
	duplicate := []TreeGrant{valid, valid}
	cases := map[string][]TreeGrant{
		"too many":             tooMany,
		"duplicate tree":       duplicate,
		"malformed tree id":    {{TreeID: "doc-1", Bucket: "default", Prefix: "", Role: RoleEditor}},
		"malformed bucket":     {{TreeID: testTreeID, Bucket: "Default", Prefix: "", Role: RoleEditor}},
		"bad prefix":           {{TreeID: testTreeID, Bucket: "default", Prefix: "trees", Role: RoleEditor}},
		"invalid role":         {{TreeID: testTreeID, Bucket: "default", Prefix: "", Role: "root"}},
		"empty role":           {{TreeID: testTreeID, Bucket: "default", Prefix: ""}},
	}
	for name, grants := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := validateScope(Scope{Bucket: "default", Role: RoleOwner, TreeGrants: grants}); err == nil {
				t.Error("validateScope error = nil, want an error")
			}
		})
	}
}
