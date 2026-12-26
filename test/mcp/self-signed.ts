// A self-signed certificate for 127.0.0.1 and localhost, for a test server that speaks https. The key is made for these
// tests and protects nothing. Made with: openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes
// -days 36500 -subj "/CN=Test MCP server" -addext "subjectAltName=IP:127.0.0.1,DNS:localhost"
export const SELF_SIGNED = {
	key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgmzA36F0Bxm4VDHMl
RMgO4Jwj11e7+JO4x05kaebsSXKhRANCAAQ2F8jJ+eN1k1gTAvVRE0G888dWyS7f
3Eg76bnLY0MvlJ8QG4gdKVczSdIcDYD3s0tpsqScmzu3phqrf7fPZ2Ie
-----END PRIVATE KEY-----
`,
	cert: `-----BEGIN CERTIFICATE-----
MIIBhTCCASygAwIBAgIUfTET767ODDzuH3ZSehuqT7X5lm4wCgYIKoZIzj0EAwIw
GjEYMBYGA1UEAwwPVGVzdCBNQ1Agc2VydmVyMCAXDTI2MTIyNjIyMTIxOFoYDzIx
MjYxMjAyMjIxMjE4WjAaMRgwFgYDVQQDDA9UZXN0IE1DUCBzZXJ2ZXIwWTATBgcq
hkjOPQIBBggqhkjOPQMBBwNCAAQ2F8jJ+eN1k1gTAvVRE0G888dWyS7f3Eg76bnL
Y0MvlJ8QG4gdKVczSdIcDYD3s0tpsqScmzu3phqrf7fPZ2Ieo04wTDAdBgNVHQ4E
FgQUSWJaNN4fwc89UWDRXwLCpw4KufswDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREE
EzARhwR/AAABgglsb2NhbGhvc3QwCgYIKoZIzj0EAwIDRwAwRAIgAq9fmIvlaDRa
p66w2DEIKPfPJOwVpCG8RMpVu7TgrmECIANtM8ZsgZUNB3u4JtSBQokZHi72GAyg
HXKOlkqMpf3D
-----END CERTIFICATE-----
`,
};
