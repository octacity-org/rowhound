-- Users for the login checks. md5 needs its password stored as md5.
CREATE USER scramuser PASSWORD 'scram-pass';
SET password_encryption = 'md5';
CREATE USER md5user PASSWORD 'md5-pass';
RESET password_encryption;
CREATE USER certuser;
CREATE USER bounceruser PASSWORD 'bouncer-pass';
GRANT pg_signal_backend TO postgres;
