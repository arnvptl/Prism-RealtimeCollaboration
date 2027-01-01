-- Core relational schema: users, documents, permissions and snapshot metadata.
-- Applied inside a transaction by the API migration runner (do not add BEGIN/COMMIT).

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  display_name text NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_email_key UNIQUE (email),
  CONSTRAINT users_email_lowercase_check CHECK (email = lower(email)),
  CONSTRAINT users_email_length_check CHECK (char_length(email) BETWEEN 3 AND 254),
  CONSTRAINT users_display_name_length_check CHECK (char_length(display_name) BETWEEN 1 AND 80),
  CONSTRAINT users_password_hash_not_blank CHECK (char_length(password_hash) > 0)
);

CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Epoch is incremented on snapshot restore; seq counters reset with it.
  epoch integer NOT NULL DEFAULT 0,
  update_seq bigint NOT NULL DEFAULT 0,
  compacted_seq bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT documents_title_length_check CHECK (char_length(title) BETWEEN 1 AND 200),
  CONSTRAINT documents_epoch_check CHECK (epoch >= 0),
  CONSTRAINT documents_update_seq_check CHECK (update_seq >= 0),
  CONSTRAINT documents_compacted_seq_check CHECK (compacted_seq >= 0 AND compacted_seq <= update_seq)
);

CREATE INDEX documents_owner_id_idx ON documents (owner_id);

CREATE TABLE document_permissions (
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL,
  granted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, user_id),
  CONSTRAINT document_permissions_role_check CHECK (role IN ('owner', 'editor', 'viewer'))
);

-- At most one owner row per document.
CREATE UNIQUE INDEX document_permissions_one_owner_idx
  ON document_permissions (document_id)
  WHERE role = 'owner';

CREATE INDEX document_permissions_user_id_idx ON document_permissions (user_id);

-- Creating a document always creates its owner membership row atomically.
CREATE FUNCTION documents_add_owner_permission() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO document_permissions (document_id, user_id, role, granted_by)
  VALUES (NEW.id, NEW.owner_id, 'owner', NEW.owner_id);
  RETURN NEW;
END;
$$;

CREATE TRIGGER documents_add_owner_permission_trg
  AFTER INSERT ON documents
  FOR EACH ROW
  EXECUTE FUNCTION documents_add_owner_permission();

CREATE TABLE snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version integer NOT NULL,
  epoch integer NOT NULL DEFAULT 0,
  s3_key text NOT NULL,
  byte_size bigint NOT NULL,
  update_count integer NOT NULL DEFAULT 0,
  state_vector bytea,
  content_sha256 char(64) NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  restored_from uuid REFERENCES snapshots(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT snapshots_document_version_key UNIQUE (document_id, version),
  CONSTRAINT snapshots_s3_key_key UNIQUE (s3_key),
  CONSTRAINT snapshots_version_check CHECK (version >= 1),
  CONSTRAINT snapshots_epoch_check CHECK (epoch >= 0),
  CONSTRAINT snapshots_byte_size_check CHECK (byte_size >= 0),
  CONSTRAINT snapshots_update_count_check CHECK (update_count >= 0),
  CONSTRAINT snapshots_content_sha256_check CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT snapshots_s3_key_not_blank CHECK (char_length(s3_key) > 0)
);

CREATE INDEX snapshots_document_version_idx ON snapshots (document_id, version DESC);
CREATE INDEX snapshots_restored_from_idx ON snapshots (restored_from);

-- Keep updated_at accurate regardless of which service performs the write.
CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER users_set_updated_at_trg
  BEFORE UPDATE ON users
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER documents_set_updated_at_trg
  BEFORE UPDATE ON documents
  FOR EACH ROW
  EXECUTE FUNCTION set_updated_at();
