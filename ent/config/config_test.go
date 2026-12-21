package config

import (
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/lolopinto/ent/internal/devschema"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type testData struct {
	DBConfig
	connStringEnv string
	expConnStr    string
	sqlAlchemyURI string
	only          bool
	skip          bool
}

func clearConfig() {
	cfgMutex.Lock()
	defer cfgMutex.Unlock()
	cfg = nil
}

func TestConfig(t *testing.T) {
	tests := map[string]testData{
		"sqlite": {
			connStringEnv: "sqlite:///foo.db",
			DBConfig: DBConfig{
				Dialect:  "sqlite",
				FilePath: "foo.db",
			},
			expConnStr:    "sqlite:///foo.db",
			sqlAlchemyURI: "sqlite:///foo.db",
		},
		"postgres": {
			connStringEnv: "postgres://ola:@localhost/tsent_test",
			DBConfig: DBConfig{
				Dialect:  "postgres",
				Database: "tsent_test",
				User:     "ola",
				Host:     "localhost",
				SslMode:  "disable",
			},
			expConnStr:    "postgres://ola:@localhost/tsent_test?sslmode=disable",
			sqlAlchemyURI: "postgresql+psycopg2://ola:@localhost/tsent_test",
		},
		"postgres with escaped password": {
			connStringEnv: "postgres://ola:kx%40jj5%2Fg@localhost/tsent_test",
			DBConfig: DBConfig{
				Dialect:  "postgres",
				Database: "tsent_test",
				User:     "ola",
				Host:     "localhost",
				SslMode:  "disable",
				Password: "kx@jj5/g",
			},
			expConnStr:    "postgres://ola:kx%40jj5%2Fg@localhost/tsent_test?sslmode=disable",
			sqlAlchemyURI: "postgresql+psycopg2://ola:kx%40jj5%2Fg@localhost/tsent_test",
		},
	}

	hasOnly := false
	hasSkip := false
	for _, test := range tests {
		if test.only {
			hasOnly = true
		}
		if test.skip {
			hasSkip = true
		}
	}

	for name, test := range tests {
		if hasOnly && !test.only {
			continue
		}
		if hasSkip && test.skip {
			continue
		}
		t.Run(name, func(t *testing.T) {
			clearConfig()
			os.Setenv("DB_CONNECTION_STRING", test.connStringEnv)

			assert.Equal(t, GetConnectionStr(), test.expConnStr)
			db := Get().DB
			assert.Equal(t, test.Dialect, db.Dialect)
			assert.Equal(t, test.FilePath, db.FilePath)
			assert.Equal(t, test.Database, db.Database)
			assert.Equal(t, test.User, db.User)
			assert.Equal(t, test.Password, db.Password)
			assert.Equal(t, test.Host, db.Host)
			assert.Equal(t, test.Pool, db.Pool)
			assert.Equal(t, test.Port, db.Port)
			assert.Equal(t, test.SslMode, db.SslMode)
			assert.Equal(t, test.expConnStr, db.GetConnectionStr())
			assert.Equal(t, test.sqlAlchemyURI, db.GetSQLAlchemyDatabaseURIgo())

			os.Unsetenv("DB_CONNECTION_STRING")
		})
	}
}

func TestConcurrentGet(t *testing.T) {
	clearConfig()
	t.Cleanup(clearConfig)
	t.Setenv("DB_CONNECTION_STRING", "sqlite:///:memory:")

	const goroutines = 32
	start := make(chan struct{})
	configs := make(chan *Config, goroutines)
	var wg sync.WaitGroup
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			configs <- Get()
		}()
	}

	close(start)
	wg.Wait()
	close(configs)

	var first *Config
	for current := range configs {
		if first == nil {
			first = current
			continue
		}
		assert.Same(t, first, current)
	}
}

func TestNestedApplicationConnection(t *testing.T) {
	t.Setenv("NODE_ENV", "development")
	t.Setenv("ENT_DEV_SCHEMA_ENABLED", "")
	root := t.TempDir()
	app := filepath.Join(root, "backend")
	child := filepath.Join(app, "dist", "jobs")
	require.NoError(t, os.MkdirAll(child, 0755))
	require.NoError(t, os.WriteFile(filepath.Join(app, "ent.yml"), nil, 0644))
	require.NoError(t, os.Mkdir(filepath.Join(root, ".git"), 0755))
	require.NoError(t, os.WriteFile(filepath.Join(root, ".git", "HEAD"), []byte("ref: refs/heads/feature"), 0644))
	require.NoError(t, devschema.WriteState(&devschema.Result{Enabled: true, SchemaName: "another_app"}, devschema.Options{RepoRoot: root}))
	db := &DBConfig{Dialect: "postgres", Host: "localhost", Database: "notes"}
	check := func(expected string) {
		t.Helper()
		uri, err := url.Parse(db.GetConnectionStr())
		require.NoError(t, err)
		assert.Equal(t, expected, uri.Query().Get("search_path"))
	}
	t.Chdir(child)
	check("")
	state := &devschema.Result{Enabled: true, BranchName: "feature", SchemaName: "feature"}
	require.NoError(t, devschema.WriteState(state, devschema.Options{SchemaPath: filepath.Join(app, "src", "schema")}))
	check("feature")
	t.Chdir(app)
	check("feature")
	db.Host = "127.0.0.1"
	db.Port = 1
	state.BranchName = "stale"
	require.NoError(t, devschema.WriteState(state, devschema.Options{RepoRoot: app}))
	_, err := db.Init()
	require.ErrorContains(t, err, "current branch")
}

func TestDevSchemaMigrationURI(t *testing.T) {
	t.Chdir(t.TempDir())
	t.Setenv("ENT_DEV_SCHEMA_ENABLED", "true")
	t.Setenv("NODE_ENV", "development")
	require.NoError(t, devschema.WriteState(&devschema.Result{
		Enabled: true, SchemaName: "ent_search", IncludePublic: true,
	}, devschema.Options{}))
	db := &DBConfig{Dialect: "postgres", Host: "localhost", Database: "notes", SslMode: "require"}
	goURI, err := url.Parse(db.GetConnectionStr())
	require.NoError(t, err)
	assert.Equal(t, "ent_search,public", goURI.Query().Get("search_path"))
	migrationURI, err := url.Parse(db.GetSQLAlchemyDatabaseURIgo())
	require.NoError(t, err)
	assert.False(t, migrationURI.Query().Has("search_path"))
	assert.Equal(t, "require", migrationURI.Query().Get("sslmode"))
}

func TestMigrationSSLMode(t *testing.T) {
	t.Setenv("ENT_DEV_SCHEMA_ENABLED", "false")
	for _, mode := range []string{"disable", "require", "verify-ca", "verify-full"} {
		t.Run(mode, func(t *testing.T) {
			db := &DBConfig{Dialect: "postgres", Host: "localhost", Port: 5432, User: "test", Password: "a@b/c", Database: "test", SslMode: mode}
			uri, err := url.Parse(db.GetSQLAlchemyDatabaseURIgo())
			assert.NoError(t, err)
			assert.Equal(t, mode, uri.Query().Get("sslmode"))
			password, _ := uri.User.Password()
			assert.Equal(t, "a@b/c", password)
		})
	}
}

func TestMigrationSSLModePresence(t *testing.T) {
	t.Setenv("ENT_DEV_SCHEMA_ENABLED", "false")
	for _, source := range []string{"url", "yaml", "struct"} {
		for _, mode := range []string{"", "disable", "require", "verify-ca", "verify-full"} {
			t.Run(source+"/"+mode, func(t *testing.T) {
				t.Setenv("PGSSLMODE", "require")
				db := &DBConfig{Dialect: "postgres", Host: "localhost", User: "test", Database: "test", SslMode: mode}
				if source == "url" {
					conn := "postgres://test@localhost/test"
					if mode != "" {
						conn += "?sslmode=" + mode
					}
					t.Setenv("DB_CONNECTION_STRING", conn)
					var err error
					db, err = parseConnectionString()
					assert.NoError(t, err)
					if mode == "" {
						assert.Contains(t, db.GetConnectionStr(), "sslmode=disable")
					}
				} else if source == "yaml" {
					t.Setenv("DB_CONNECTION_STRING", "")
					path := t.TempDir() + "/database.yml"
					content := "dialect: postgres\nhost: localhost\nuser: test\ndatabase: test\n"
					if mode != "" {
						content += "sslmode: " + mode + "\n"
					}
					assert.NoError(t, os.WriteFile(path, []byte(content), 0600))
					t.Setenv("PATH_TO_DB_FILE", path)
					db = loadDBConfig()
				}
				uri, err := url.Parse(db.GetSQLAlchemyDatabaseURIgo())
				assert.NoError(t, err)
				assert.Equal(t, mode != "", uri.Query().Has("sslmode"))
				assert.Equal(t, mode, uri.Query().Get("sslmode"))
			})
		}
	}
}
