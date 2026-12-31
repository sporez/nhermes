// Derived from the gateway's append-only room log. Apply exactly the same transitions on upgrade
// and inside each append transaction. Pointers to the log keep message text in one place.
export const ROOM_HISTORY = `
CREATE INDEX room_display ON room_events(room_id, payload ->> 'thread_id', seq)
	WHERE kind IN ('message.user','message.member','turn.failed') OR
		(kind='room.activity' AND payload ->> 'status' NOT IN ('', 'settled'));
CREATE INDEX room_disband ON room_events(room_id, seq) WHERE kind='room.disbanded';
CREATE INDEX room_messages ON room_events(room_id, payload ->> 'thread_id', seq)
	WHERE kind IN ('message.user','message.member');
CREATE INDEX room_discussion ON room_events(room_id, payload ->> 'discussion_event_id', seq)
	WHERE kind IN ('message.member','turn.settled','turn.failed');
CREATE INDEX room_committed ON room_events(room_id, payload ->> 'message_event_id') WHERE kind='turn.settled';

CREATE TABLE room_threads (
	room TEXT NOT NULL, thread TEXT NOT NULL, messages INTEGER NOT NULL, last_active REAL NOT NULL,
	pending INTEGER, PRIMARY KEY (room, thread)
) WITHOUT ROWID;
CREATE INDEX room_next ON room_threads(room, pending) WHERE pending IS NOT NULL;
CREATE TABLE room_open (
	room TEXT NOT NULL, turn TEXT NOT NULL, member TEXT, discussion TEXT, start INTEGER NOT NULL, waiting INTEGER,
	PRIMARY KEY (room, turn)
) WITHOUT ROWID;
CREATE TABLE room_seen (
	room TEXT NOT NULL, thread TEXT NOT NULL, member TEXT NOT NULL, through INTEGER NOT NULL,
	PRIMARY KEY (room, thread, member)
) WITHOUT ROWID;

CREATE VIEW room_input AS SELECT room_id, seq, kind, payload, created_at FROM room_events;
CREATE TRIGGER index_room_message INSTEAD OF INSERT ON room_input WHEN new.kind IN ('message.user','message.member') BEGIN
	INSERT INTO room_threads VALUES (new.room_id, new.payload ->> 'thread_id', 1, new.created_at, CASE WHEN new.kind='message.user' THEN new.seq END)
	ON CONFLICT(room, thread) DO UPDATE SET messages = messages + 1, last_active = max(last_active, excluded.last_active),
		pending = coalesce(excluded.pending, pending);
END;
CREATE TRIGGER index_room_start INSTEAD OF INSERT ON room_input WHEN new.kind='turn.started' BEGIN
	INSERT INTO room_open VALUES (new.room_id, new.payload ->> 'turn_id', new.payload ->> 'member_id', new.payload ->> 'discussion_event_id', new.seq, NULL);
END;
CREATE TRIGGER index_room_terminal INSTEAD OF INSERT ON room_input WHEN new.kind IN ('turn.settled','turn.failed') BEGIN
	DELETE FROM room_open WHERE room = new.room_id AND turn = new.payload ->> 'turn_id';
	INSERT INTO room_seen VALUES (new.room_id, new.payload ->> 'thread_id', new.payload ->> 'member_id',
		max(coalesce(new.payload ->> 'seen_through_seq', 0), coalesce((SELECT seq FROM room_events WHERE room_id = new.room_id
			AND event_id = new.payload ->> 'message_event_id' AND kind = 'message.member' AND new.kind='turn.settled'
			AND NOT coalesce(new.payload ->> 'passed', 0)), 0)))
	ON CONFLICT(room, thread, member) DO UPDATE SET through = max(through, excluded.through);
END;
CREATE TRIGGER index_room_activity INSTEAD OF INSERT ON room_input WHEN new.kind='room.activity' BEGIN
	UPDATE room_threads SET pending = NULL WHERE room = new.room_id AND new.payload ->> 'status' IN ('settled','bounded')
		AND pending = (SELECT seq FROM room_events WHERE room_id = new.room_id AND event_id = new.payload ->> 'discussion_event_id');
	UPDATE room_open SET waiting = new.seq WHERE room = new.room_id AND member = new.payload ->> 'member_id'
		AND discussion = new.payload ->> 'discussion_event_id' AND new.payload ->> 'status' NOT IN ('','settled','bounded');
END;
CREATE TRIGGER index_room_stop INSTEAD OF INSERT ON room_input WHEN new.kind IN ('room.disbanded','room.stop_requested') BEGIN
	UPDATE room_threads SET pending = NULL WHERE room = new.room_id AND pending IS NOT NULL;
	DELETE FROM room_open WHERE room = new.room_id AND new.kind='room.disbanded';
END;
INSERT INTO room_input SELECT room_id, seq, kind, payload, created_at FROM room_events ORDER BY room_id, seq;
CREATE TRIGGER index_room_event AFTER INSERT ON room_events BEGIN
	INSERT INTO room_input VALUES (new.room_id, new.seq, new.kind, new.payload, new.created_at);
END;
`;
