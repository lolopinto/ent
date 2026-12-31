package db

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestValidateDeletion(t *testing.T) {
	before := &dbSchema{tableMap: map[string]*dbTable{
		"users": {}, "contacts": {}, "contact_owners_edges": {}, "assoc_edge_config": {},
	}}
	after := &dbSchema{tableMap: map[string]*dbTable{"users": {}, "assoc_edge_config": {}}}
	valid := migrationChanges{
		"contacts":             {{"change": "drop_index"}, {"change": "drop_table"}},
		"contact_owners_edges": {{"change": "drop_table"}},
		"assoc_edge_config":    {{"change": "remove_edges"}},
	}
	drops, err := validateDeletion(before, after, "contacts", valid)
	require.NoError(t, err)
	require.Equal(t, []string{"contact_owners_edges", "contacts"}, drops)
	_, err = validateDeletion(before, after, "users", valid)
	require.ErrorContains(t, err, "users")
	for _, op := range []string{"drop_table", "drop_column", "drop_index", "remove_rows", "unknown"} {
		valid["users"] = []migrationChange{{"change": op}}
		_, err := validateDeletion(before, after, "contacts", valid)
		require.ErrorContains(t, err, "users")
	}
	delete(valid, "users")
	delete(valid, "contacts")
	_, err = validateDeletion(before, after, "contacts", valid)
	require.ErrorContains(t, err, "contacts")
}
