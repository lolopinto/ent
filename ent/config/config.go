package config

import (
	"fmt"
	"log"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"

	"github.com/jmoiron/sqlx"
	"github.com/joho/godotenv"
	"github.com/lib/pq"
	"github.com/lolopinto/ent/internal/devschema"
	"github.com/lolopinto/ent/internal/util"
	"gopkg.in/yaml.v3"
)

type Config struct {
	DB *DBConfig
}

type DBConfig struct {
	Dialect    string `yaml:"dialect"`
	Database   string `yaml:"database"`
	User       string `yaml:"user"`
	Password   string `yaml:"password"`
	Host       string `yaml:"host"`
	Port       int    `yaml:"port"`
	Pool       int    `yaml:"pool"`
	SslMode    string `yaml:"sslmode"`
	FilePath   string `yaml:"filePath"`
	connString string

	sslModeDefaulted bool
}

func (db *DBConfig) GetConnectionStr() string {
	if db.Dialect == "postgres" {
		res, err := devschema.Resolve(nil, devschema.Options{})
		if err != nil {
			log.Printf("devschema resolve failed: %v", err)
		}
		return db.getConnectionStr("postgres", true, res)
	}
	return db.connString
}

// GetConnectionStrWithoutDevSchema returns the base connection string without
// deriving branch-local search_path settings. Admin commands such as
// prune_schemas use this path so dry-runs stay free of dev-schema side effects.
func (db *DBConfig) GetConnectionStrWithoutDevSchema() string {
	if db.Dialect == "postgres" {
		return db.getConnectionStr("postgres", true, nil)
	}
	return db.connString
}

func (db *DBConfig) GetSQLAlchemyDatabaseURIgo() string {
	if db.Dialect == "postgres" {
		// Omit an unspecified mode so libpq can honor PGSSLMODE and its defaults.
		explicitSSLMode := db.SslMode != "" && !(db.sslModeDefaulted && db.SslMode == "disable")
		// psycopg2 rejects a search_path URL parameter. auto_schema receives
		// the resolved schema and public fallback via its own CLI flags.
		return db.getConnectionStr("postgresql+psycopg2", explicitSSLMode, nil)
	}
	return db.connString
}

func (db *DBConfig) Init() (*sqlx.DB, error) {
	// Resolve once before opening the pool. A stale state file must not
	// allow even the initial connection to fall back to the default path.
	res, err := devschema.Resolve(nil, devschema.Options{})
	if err != nil {
		return nil, err
	}
	var driverName, connString string
	if db.Dialect == "sqlite" {
		if res != nil && res.Enabled {
			return nil, fmt.Errorf("dev branch schemas are only supported for postgres")
		}
		driverName = "sqlite3"
		connString = db.FilePath
	} else {
		driverName = "postgres"
		connString = db.getConnectionStr("postgres", true, res)
	}

	db2, err := sqlx.Open(driverName, connString)
	if err != nil {
		fmt.Println("error opening db", err)
		return nil, err
	}
	initialized := false
	defer func() {
		if !initialized {
			_ = db2.Close()
		}
	}()

	err = db2.Ping()
	if err != nil {
		fmt.Println("DB unreachable", err)
		return nil, err
	}
	if res != nil && res.Enabled {
		if res.SchemaName != "" {
			if err := devschema.EnsureSchema(db2, res.SchemaName); err != nil {
				return nil, err
			}
			if err := devschema.TouchSchema(db2, res.SchemaName, res.BranchName); err != nil {
				log.Printf("devschema touch failed: %v", err)
			}
		}
		if res.PruneEnabled {
			if _, err := devschema.PruneSchemas(db2, devschema.PruneOptions{
				Prefix: devschema.DefaultPrefix,
				Days:   res.PruneDays,
				DryRun: false,
			}); err != nil {
				log.Printf("devschema prune failed: %v", err)
			}
		}
	}
	initialized = true
	return db2, nil
}

func (r *DBConfig) setDbName(val string) {
	r.Database = val
}

func (r *DBConfig) setUser(val string) {
	r.User = val
}

func (r *DBConfig) setPassword(val string) {
	r.Password = val
}

func (r *DBConfig) setHost(val string) {
	r.Host = val
}

func (r *DBConfig) setPort(val string) {
	port, err := strconv.Atoi(val)
	if err != nil {
		panic(err)
	}
	r.Port = port
}

func (r *DBConfig) setSSLMode(val string) {
	r.SslMode = val
	r.sslModeDefaulted = false
}

func (dbData *DBConfig) getConnectionStr(driver string, sslmode bool, res *devschema.Result) string {
	format := "{driver}://{user}:{password}@{host}/{dbname}"
	parts := []string{
		"{driver}", driver,
		"{user}", url.QueryEscape(dbData.User),
		"{password}", url.QueryEscape(dbData.Password),
		"{host}", url.QueryEscape(dbData.Host),
		"{dbname}", url.QueryEscape(dbData.Database),
	}
	if dbData.Port != 0 {
		format = "{driver}://{user}:{password}@{host}:{port}/{dbname}"
		parts = append(parts, "{port}", strconv.Itoa(dbData.Port))
	}

	if sslmode {
		format = format + "?sslmode={sslmode}"
		parts = append(parts,
			"{sslmode}", dbData.SslMode,
		)
	}

	if res != nil && res.Enabled && res.SchemaName != "" {
		searchPath := res.SchemaName
		if res.IncludePublic {
			searchPath = fmt.Sprintf("%s,public", res.SchemaName)
		}
		if strings.Contains(format, "?") {
			format = format + "&search_path={search_path}"
		} else {
			format = format + "?search_path={search_path}"
		}
		parts = append(parts, "{search_path}", url.QueryEscape(searchPath))
	}
	r := strings.NewReplacer(parts...)

	return r.Replace(format)
}

func init() {
	// load any .env file if it exists
	if err := godotenv.Load(); err != nil {
	}
}

var (
	cfg      *Config
	cfgMutex sync.RWMutex
)

// Get returns the singleton config for the application
func Get() *Config {
	cfgMutex.RLock()
	current := cfg
	cfgMutex.RUnlock()
	if current != nil {
		return current
	}

	cfgMutex.Lock()
	defer cfgMutex.Unlock()
	if cfg == nil {
		cfg = &Config{
			DB: loadDBConfig(),
		}
	}
	return cfg
}

type Dialect string

const (
	SQLite   Dialect = "sqlite"
	Postgres Dialect = "postgres"
)

func GetAllDialects() []Dialect {
	return []Dialect{
		SQLite,
		Postgres,
	}
}

func IsSQLiteDialect() bool {
	return Get().DB.Dialect == string(SQLite)
}

func GetDialect() Dialect {
	return Dialect(Get().DB.Dialect)
}

func GetConnectionStr() string {
	cfg := Get()
	if cfg == nil {
		log.Fatalf("invalid config")
	}
	return cfg.DB.GetConnectionStr()
}

func ResetConfig(rdbi *DBConfig) {
	cfgMutex.Lock()
	defer cfgMutex.Unlock()
	cfg = &Config{
		DB: rdbi,
	}
}

func parseConnectionString() (*DBConfig, error) {
	// DB_CONNECTION_STRING trumps file
	conn := util.GetEnv("DB_CONNECTION_STRING", "")

	if conn == "" {
		return nil, nil
	}

	// sqlite...
	if strings.HasPrefix(conn, "sqlite:///") {
		filePath := strings.TrimPrefix(conn, "sqlite:///")
		return &DBConfig{
			Dialect:    "sqlite",
			FilePath:   filePath,
			connString: conn,
		}, nil
	}

	url, err := pq.ParseURL(conn)
	if err != nil {
		return nil, fmt.Errorf("error parsing url: %w", err)
	}
	parts := strings.Split(url, " ")

	r := &DBConfig{
		// only postgres supported for now
		Dialect:          "postgres",
		SslMode:          "disable",
		sslModeDefaulted: true,
	}
	m := map[string]func(string){
		"dbname":      r.setDbName,
		"host":        r.setHost,
		"user":        r.setUser,
		"password":    r.setPassword,
		"port":        r.setPort,
		"sslmode":     r.setSSLMode,
		"search_path": func(string) {},
		"options":     func(string) {},
	}

	for _, part := range parts {

		parts2 := strings.Split(part, "=")
		if len(parts2) != 2 {
			log.Fatal("invalid 2")
		}

		fn := m[parts2[0]]
		if fn == nil {
			return nil, fmt.Errorf("invalid key %s in url", parts2[0])
		}

		// TODO handle this better
		// API changed and we need to handle it...
		v := parts2[1]
		if v != "" {
			if v[0] == '\'' && v[len(v)-1] == '\'' {
				v = v[1 : len(v)-1]
			}
		}
		fn(v)
	}
	return r, nil
}

func loadDBConfig() *DBConfig {
	// DB_CONNECTION_STRING trumps file
	dbInfo, err := parseConnectionString()
	if err != nil {
		panic(err)
	}
	if dbInfo != nil {
		return dbInfo
	}

	path := util.GetEnv("PATH_TO_DB_FILE", "config/database.yml")
	_, err = os.Stat(path)
	if err != nil {
		log.Fatalf("no way to get db config :%v", err)
	}

	b, err := os.ReadFile(path)
	if err != nil {
		log.Fatalf("could not read yml file to load db: %v", err)
	}

	var dbData DBConfig
	err = yaml.Unmarshal(b, &dbData)
	if err != nil {
		log.Fatal(err)
		log.Fatalf("error unmarshalling file: %v", err)
	}

	// validate that this is something useful
	if dbData.Host == "" ||
		dbData.User == "" ||
		dbData.Database == "" ||
		dbData.Dialect != "postgres" {
		log.Fatalf("invalid database configuration")
	}

	return &dbData
}
