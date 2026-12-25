package store

import (
	"encoding/base64"
	"encoding/json"
	"strconv"
)

// encodeCursor makes the cursor of a list out of the sort key of its last row.
func encodeCursor(list string, key ...any) string {
	b, err := json.Marshal(append([]any{list}, key...))
	if err != nil {
		panic(err) // keys are strings, numbers and times
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// decodeCursor reads what [encodeCursor] made for the same list into pointers.
func decodeCursor(cursor, list string, key ...any) error {
	bad := refuse("invalid", "the cursor is not one of this list")
	raw, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil {
		return bad
	}
	var (
		parts []json.RawMessage
		of    string
	)
	if json.Unmarshal(raw, &parts) != nil || len(parts) != len(key)+1 ||
		json.Unmarshal(parts[0], &of) != nil || of != list {
		return bad
	}
	for i, p := range key {
		if json.Unmarshal(parts[i+1], p) != nil {
			return bad
		}
	}
	return nil
}

// cut takes the row that was read past the limit off, and makes the cursor of the
// next page when there was one.
func cut[T any](rows []T, limit int, cursor func(T) string) ([]T, string) {
	if rows == nil {
		rows = []T{}
	}
	if len(rows) <= limit {
		return rows, ""
	}
	rows = rows[:limit]
	return rows, cursor(rows[limit-1])
}

// query collects the conditions of a list and their arguments.
type query struct{ args []any }

func (q *query) arg(v any) string {
	q.args = append(q.args, v)
	return "$" + strconv.Itoa(len(q.args))
}
