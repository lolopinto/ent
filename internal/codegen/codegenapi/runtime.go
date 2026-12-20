package codegenapi

import (
	"fmt"
	"os"
)

func ParseRuntimeValue(runtime string) (Runtime, error) {
	switch runtime {
	case "", string(RuntimeNode):
		return RuntimeNode, nil
	case string(RuntimeBun):
		return RuntimeBun, nil
	default:
		return "", fmt.Errorf("invalid runtime %q. valid values: %s, %s", runtime, RuntimeNode, RuntimeBun)
	}
}

func ParsePostgresDriverValue(driver string) (PostgresDriver, error) {
	switch driver {
	case "", string(PostgresDriverPG):
		return PostgresDriverPG, nil
	case string(PostgresDriverBun):
		return PostgresDriverBun, nil
	default:
		return "", fmt.Errorf("invalid postgresDriver %q. valid values: %s, %s", driver, PostgresDriverPG, PostgresDriverBun)
	}
}

// ResolveRuntime applies the same environment overrides for script execution
// and code generation. Empty overrides explicitly select the defaults.
func ResolveRuntime(runtime, driver string) (Runtime, PostgresDriver, error) {
	if v, ok := os.LookupEnv("ENT_RUNTIME"); ok {
		runtime = v
	}
	if v, ok := os.LookupEnv("ENT_POSTGRES_DRIVER"); ok {
		driver = v
	}
	r, err := ParseRuntimeValue(runtime)
	if err != nil {
		return "", "", err
	}
	d, err := ParsePostgresDriverValue(driver)
	return r, d, err
}
