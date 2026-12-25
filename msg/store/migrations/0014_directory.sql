-- What the control plane last said of a tenant, a board or a key, for servers that start
-- while it is away. It is encrypted, as secrets are in it, and only kept where the
-- operator asked for that.
CREATE TABLE directory_answers (
    name   text        PRIMARY KEY,
    sealed bytea       NOT NULL,
    at     timestamptz NOT NULL
);
