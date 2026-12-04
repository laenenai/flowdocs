# Least-privilege policy for the application token used by the e2e stack.
# The application may only wrap/unwrap document DEKs with one Transit key.
path "transit/encrypt/lexical-documents" {
  capabilities = ["update"]
}

path "transit/decrypt/lexical-documents" {
  capabilities = ["update"]
}

path "transit/keys/lexical-documents" {
  capabilities = ["read"]
}
