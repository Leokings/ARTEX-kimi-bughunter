package db

import (
	"database/sql"
	"errors"
	"strings"
	"time"
)

type TaskLLMWait struct {
	TaskID     int64
	Until      time.Time
	Reason     string
	Credential string
}

func (d *DB) SetTaskLLMWait(taskID int64, until time.Time, reason, credential string) (bool, error) {
	var inserted bool
	err := d.QueryRow(`INSERT INTO task_llm_waits(task_id, wait_until, reason, credential) VALUES ($1,$2,$3,$4)
ON CONFLICT (task_id) DO UPDATE SET wait_until=EXCLUDED.wait_until, reason=EXCLUDED.reason, credential=EXCLUDED.credential, updated_at=now()
RETURNING (xmax = 0)`, taskID, until, truncateUTF8(strings.TrimSpace(reason), 1000), truncateUTF8(credential, 200)).Scan(&inserted)
	return inserted, err
}

func (d *DB) ClearTaskLLMWait(taskID int64) (cleared bool, credential string, deadline *time.Time, err error) {
	tx, err := d.Begin()
	if err != nil {
		return false, "", nil, err
	}
	defer tx.Rollback()
	var since time.Time
	if err := tx.QueryRow(`DELETE FROM task_llm_waits WHERE task_id=$1 RETURNING created_at, credential`, taskID).Scan(&since, &credential); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return false, "", nil, nil
		}
		return false, "", nil, err
	}
	var dl sql.NullTime
	err = tx.QueryRow(`UPDATE tasks SET deadline_at = deadline_at + (now() - $2::timestamptz)
WHERE id=$1 AND deadline_at IS NOT NULL RETURNING deadline_at`, taskID, since).Scan(&dl)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, "", nil, err
	}
	if err := tx.Commit(); err != nil {
		return false, "", nil, err
	}
	if dl.Valid {
		deadline = &dl.Time
	}
	return true, credential, deadline, nil
}

func (d *DB) TaskLLMWaits() ([]TaskLLMWait, error) {
	rows, err := d.Query(`SELECT w.task_id, w.wait_until, w.reason, w.credential FROM task_llm_waits w
JOIN tasks t ON t.id=w.task_id AND t.deleted_at IS NULL ORDER BY w.task_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []TaskLLMWait
	for rows.Next() {
		var w TaskLLMWait
		if err := rows.Scan(&w.TaskID, &w.Until, &w.Reason, &w.Credential); err != nil {
			return nil, err
		}
		out = append(out, w)
	}
	return out, rows.Err()
}
