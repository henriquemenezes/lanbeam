package signal

import (
	"crypto/ecdsa"
	"crypto/x509"
	"net"
	"testing"
	"time"
)

func TestSelfSignedCert(t *testing.T) {
	ips := []net.IP{net.ParseIP("192.168.1.10"), net.ParseIP("10.0.0.5")}
	cert, err := SelfSignedCert(ips)
	if err != nil {
		t.Fatal(err)
	}
	if len(cert.Certificate) != 1 {
		t.Fatalf("chain length = %d, want 1", len(cert.Certificate))
	}
	parsed, err := x509.ParseCertificate(cert.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}

	if _, ok := cert.PrivateKey.(*ecdsa.PrivateKey); !ok {
		t.Fatalf("private key is %T, want *ecdsa.PrivateKey", cert.PrivateKey)
	}
	if err := parsed.VerifyHostname("localhost"); err != nil {
		t.Errorf("localhost not covered: %v", err)
	}
	for _, host := range []string{"127.0.0.1", "::1", "192.168.1.10", "10.0.0.5"} {
		if err := parsed.VerifyHostname(host); err != nil {
			t.Errorf("%s not covered: %v", host, err)
		}
	}

	now := time.Now()
	if now.Before(parsed.NotBefore) || now.After(parsed.NotAfter) {
		t.Errorf("cert not currently valid: %v .. %v", parsed.NotBefore, parsed.NotAfter)
	}
	if got := parsed.NotAfter.Sub(parsed.NotBefore); got > 366*24*time.Hour+time.Hour {
		t.Errorf("validity too long: %v", got)
	}
	if parsed.KeyUsage != x509.KeyUsageDigitalSignature {
		t.Errorf("KeyUsage = %v, want KeyUsageDigitalSignature only for ECDSA", parsed.KeyUsage)
	}
	hasServerAuth := false
	for _, eku := range parsed.ExtKeyUsage {
		if eku == x509.ExtKeyUsageServerAuth {
			hasServerAuth = true
		}
	}
	if !hasServerAuth {
		t.Error("missing ServerAuth extended key usage")
	}
}

func TestSelfSignedCertsAreUnique(t *testing.T) {
	a, err := SelfSignedCert(nil)
	if err != nil {
		t.Fatal(err)
	}
	b, err := SelfSignedCert(nil)
	if err != nil {
		t.Fatal(err)
	}
	pa, _ := x509.ParseCertificate(a.Certificate[0])
	pb, _ := x509.ParseCertificate(b.Certificate[0])
	if pa.SerialNumber.Cmp(pb.SerialNumber) == 0 {
		t.Error("two certs share a serial number")
	}
}

func TestLANAddressesAreIPv4NonLoopback(t *testing.T) {
	for _, ip := range LANAddresses() {
		if ip.To4() == nil {
			t.Errorf("%v is not IPv4", ip)
		}
		if ip.IsLoopback() {
			t.Errorf("%v is loopback", ip)
		}
		if ip.IsLinkLocalUnicast() {
			t.Errorf("%v is link-local", ip)
		}
	}
	if !isVirtualInterface("docker0") || !isVirtualInterface("br-abc123") || !isVirtualInterface("tailscale0") {
		t.Error("expected virtual interfaces to be detected")
	}
	if isVirtualInterface("eth0") || isVirtualInterface("wlan0") || isVirtualInterface("enp3s0") {
		t.Error("physical LAN interfaces misclassified as virtual")
	}
}
