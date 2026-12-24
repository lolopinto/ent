package file

import (
	"os"
	"path/filepath"
	"testing"
	"testing/fstest"
	"text/template"

	"github.com/stretchr/testify/require"
)

func TestTemplatedBasedFileWriterTrimsGeneratedPythonTrailingWhitespace(t *testing.T) {
	tmpDir := t.TempDir()
	templatePath := filepath.Join(tmpDir, "schema.tmpl")
	contents := "first line" + "  \n" +
		"blank line follows\n" +
		"   \n" +
		"last line" + "\t \n\n"

	require.NoError(t, os.WriteFile(templatePath, []byte(contents), 0o644))

	writer := &TemplatedBasedFileWriter{
		TemplateFS:   os.DirFS(tmpDir),
		TemplatePath: "schema.tmpl",
		PathToFile:   "schema.py",
	}

	b, err := writer.generateBytes()
	require.NoError(t, err)
	require.Equal(t, "first line\nblank line follows\n\nlast line\n", string(b))
}

func TestTemplateIncludesUseTheSameFilesystem(t *testing.T) {
	writer := &TemplatedBasedFileWriter{
		TemplateFS: fstest.MapFS{
			"nested/main.tmpl": {Data: []byte(`{{template "part.tmpl" .}}`)},
			"shared/part.tmpl": {Data: []byte(`{{label .}}`)},
			"other/part.tmpl":  {Data: []byte("unrelated")},
		},
		TemplatePath:       "nested/main.tmpl",
		OtherTemplateFiles: []string{"shared/part.tmpl"},
		FuncMap:            template.FuncMap{"label": func(v string) string { return "field " + v }},
		Data:               "name",
	}
	b, err := writer.generateBytes()
	require.NoError(t, err)
	require.Equal(t, "field name", string(b))

	writer.OtherTemplateFiles = []string{"missing.tmpl"}
	_, err = writer.generateBytes()
	require.ErrorContains(t, err, "missing.tmpl")
}
