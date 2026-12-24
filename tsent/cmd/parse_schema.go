package cmd

import (
	"fmt"
	"os"
	"time"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/db"
	"github.com/lolopinto/ent/internal/schema"
	"github.com/lolopinto/ent/internal/schema/base"
	"github.com/lolopinto/ent/internal/schema/input"
)

func parseSchemaFromConfig(cfg *codegen.Config) (*schema.Schema, error) {
	return parseSchema(cfg, false)
}

func parseSchema(cfg *codegen.Config, upgrade bool) (*schema.Schema, error) {
	start := time.Now()
	path, err := os.Getwd()
	if err != nil {
		return nil, err
	}
	raw, err := input.ParseSchemaFromTSDir(path, false)
	if err != nil {
		return nil, err
	}
	// Read the current shared revisions before replaying pending migrations.
	// Resolve edges only after the upgrade has restored their stored IDs.
	if upgrade {
		t := time.Now()
		if err := db.UpgradeDB(cfg, "head", false, raw); err != nil {
			return nil, err
		}
		if rootInfo.debug {
			fmt.Println("maybe upgrade took", time.Since(t))
		}
	}
	s, err := schema.ParseFromInputSchema(cfg, raw, base.TypeScript)
	if rootInfo.debug {
		fmt.Println("parse schema took", time.Since(start))
	}
	return s, err
}

func parseSchemaNoConfig() (*schema.Schema, error) {
	cfg, err := codegen.NewConfig("src/schema", "")
	if err != nil {
		return nil, err
	}
	return parseSchemaFromConfig(cfg)
}
