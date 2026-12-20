package db

import (
	"database/sql"
	"errors"
	"fmt"

	"github.com/lolopinto/ent/ent/config"
	"github.com/lolopinto/ent/internal/devschema"
	"github.com/lolopinto/ent/internal/schema"
)

func (s *dbSchema) useExtension(ref *schema.ExtensionReference) string {
	if s.references == nil {
		s.references = make(map[schema.ExtensionReference]bool)
	}
	s.references[*ref] = true
	return ref.QualifiedName()
}

// Validate before writing schema.py. An object with the right spelling in the
// right namespace can still belong to an entirely different extension.
func (s *dbSchema) checkExtensionLocations() error {
	var db *sql.DB
	for _, ext := range s.schema.DBExtensions() {
		if ext.InstallSchema == "" {
			continue
		}
		if db == nil {
			var err error
			db, err = sql.Open("postgres", config.Get().DB.GetConnectionStrWithoutDevSchema())
			if err != nil {
				return err
			}
			defer db.Close()
		}
		var actual string
		var oid int64
		err := db.QueryRow(`SELECT n.nspname, e.oid FROM pg_catalog.pg_extension e
            JOIN pg_catalog.pg_namespace n ON n.oid=e.extnamespace
            WHERE lower(e.extname)=lower($1)`, ext.Name).Scan(&actual, &oid)
		if errors.Is(err, sql.ErrNoRows) {
			mode, err := devschema.Resolve(nil, devschema.Options{SchemaPath: s.cfg.GetRootPathToConfigs()})
			if err != nil {
				return err
			}
			if ext.ProvisionedBy == "external" || mode.Enabled {
				return fmt.Errorf("provision extension %s in schema %q before generating", ext.Name, ext.InstallSchema)
			}
			continue // A database migration can install a new extension.
		}
		if err != nil {
			return fmt.Errorf("checking installation of extension %s: %w", ext.Name, err)
		}
		if actual != ext.InstallSchema {
			return fmt.Errorf("extension %s installed in %q, expected installSchema %q. Align the installation before generating", ext.Name, actual, ext.InstallSchema)
		}
		for ref := range s.references {
			if ref.Extension == ext {
				if err := validateExtensionReference(ref, db, oid); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func validateExtensionReference(ref schema.ExtensionReference, db *sql.DB, oid int64) error {
	var owned bool
	err := db.QueryRow(`SELECT EXISTS (
        SELECT FROM pg_catalog.pg_depend d
        JOIN pg_catalog.pg_namespace n ON n.nspname = $2
        WHERE d.refclassid = 'pg_catalog.pg_extension'::regclass
          AND d.refobjid = $1 AND d.deptype = 'e'
          AND (
            ($4 = '' AND d.classid = 'pg_catalog.pg_type'::regclass AND EXISTS (
                SELECT FROM pg_catalog.pg_type t WHERE t.oid = d.objid
                  AND t.typname = $3 AND t.typnamespace = n.oid
            )) OR
            (d.classid = 'pg_catalog.pg_opclass'::regclass AND EXISTS (
                SELECT FROM pg_catalog.pg_opclass o
                JOIN pg_catalog.pg_am a ON a.oid = o.opcmethod
                WHERE a.amname = $4 AND o.oid = d.objid
                  AND o.opcname = $3 AND o.opcnamespace = n.oid
            ))
          )
    )`, oid, ref.Extension.InstallSchema, ref.Name, ref.Method).Scan(&owned)
	if err != nil {
		return err
	}
	if !owned {
		kind := "type"
		if ref.Method != "" {
			kind = ref.Method + " operator class"
		}
		return fmt.Errorf("extension %s does not own %s %s.%s", ref.Extension.Name, kind, ref.Extension.InstallSchema, ref.Name)
	}
	return nil
}
