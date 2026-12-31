// Index the normal sidebar order and keep a small posting list per trigram. No second copy of
// titles/previews. conversation_id is unique, including for remote sessions, and survives VACUUM.
export const CATALOG = `
CREATE INDEX sessions_sidebar ON sessions(archived, pinned DESC, last_active DESC)
	WHERE deleted = 0 AND ephemeral = 0 AND kind NOT IN ('room','delegate','bot','bot-work');
CREATE INDEX sessions_search_order ON sessions(pinned DESC, last_active DESC)
	WHERE deleted = 0 AND ephemeral = 0 AND kind NOT IN ('room','delegate','bot','bot-work');
CREATE VIRTUAL TABLE session_terms USING fts5(words, tokenize='trigram', content='', contentless_delete=1, detail=none);
INSERT INTO session_terms(rowid, words) SELECT conversation_id, title || ' ' || preview FROM sessions WHERE deleted=0 AND ephemeral=0;
CREATE TRIGGER session_terms_add AFTER INSERT ON sessions WHEN new.deleted=0 AND new.ephemeral=0 BEGIN
	INSERT INTO session_terms(rowid, words) VALUES (new.conversation_id, new.title || ' ' || new.preview);
END;
CREATE TRIGGER session_terms_remove AFTER DELETE ON sessions BEGIN
	DELETE FROM session_terms WHERE rowid = old.conversation_id;
END;
CREATE TRIGGER session_terms_change AFTER UPDATE OF title, preview, deleted, ephemeral, conversation_id ON sessions
WHEN old.title != new.title OR old.preview != new.preview OR old.deleted != new.deleted
	OR old.ephemeral != new.ephemeral OR old.conversation_id != new.conversation_id BEGIN
	DELETE FROM session_terms WHERE rowid = old.conversation_id;
	INSERT INTO session_terms(rowid, words) SELECT new.conversation_id, new.title || ' ' || new.preview WHERE new.deleted=0 AND new.ephemeral=0;
END;
`;
