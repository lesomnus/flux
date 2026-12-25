-- One server for all: roster's two planes (the first is POSTGRES_DB), the issuer's,
-- the control plane's, and the message server's, which compose.full.yaml has.
CREATE DATABASE roster_control;
CREATE DATABASE hydra;
CREATE DATABASE flux;
CREATE DATABASE flux_msg;
