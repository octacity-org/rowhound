#!/bin/sh
# Test certificates for the spike: a CA, a server certificate for "localhost" and "pg-ssl" (not 127.0.0.1, so
# verify-full can be checked against a name the certificate doesn't have), a client certificate for "certuser" with
# an encrypted key, and a second CA that signed nothing, for verify-ca/verify-full failures.
set -e
cd /certs
openssl req -new -x509 -days 3650 -nodes -subj "/CN=Spike CA" -keyout ca.key -out ca.crt
openssl req -new -x509 -days 3650 -nodes -subj "/CN=Other CA" -keyout other-ca.key -out other-ca.crt
openssl req -new -nodes -subj "/CN=localhost" -keyout server.key -out server.csr
printf "subjectAltName=DNS:localhost,DNS:pg-ssl\n" > server.ext
openssl x509 -req -days 3650 -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -extfile server.ext -out server.crt
openssl req -new -nodes -subj "/CN=certuser" -keyout client-plain.key -out client.csr
openssl x509 -req -days 3650 -in client.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out client.crt
openssl pkcs8 -topk8 -in client-plain.key -out client.key -passout pass:spike-key-pass
rm -f server.csr client.csr server.ext client-plain.key ca.srl
chmod 644 *.crt client.key
chmod 600 server.key ca.key other-ca.key
chown 999:999 server.key
