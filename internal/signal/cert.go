package signal

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"net"
	"strings"
	"time"
)

// SelfSignedCert generates an in-memory ECDSA P-256 certificate valid for
// localhost and every address in ips. Nothing is written to disk; a new cert
// is minted on each run, matching the no-persistence design.
func SelfSignedCert(ips []net.IP) (tls.Certificate, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return tls.Certificate{}, err
	}

	sans := append([]net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")}, ips...)
	tmpl := x509.Certificate{
		SerialNumber:          serial,
		Subject:               pkix.Name{CommonName: "LanBeam local relay", Organization: []string{"LanBeam"}},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		DNSNames:              []string{"localhost"},
		IPAddresses:           sans,
	}
	der, err := x509.CreateCertificate(rand.Reader, &tmpl, &tmpl, &key.PublicKey, key)
	if err != nil {
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, nil
}

// LANAddresses lists the machine's non-loopback, non-link-local unicast IPv4
// addresses — the URLs other devices on the network can reach. The address
// selected by the default route is placed first (followed by physical LAN
// interfaces ahead of virtual bridges such as Docker/VPNs) so onboarding QR
// codes pick the reachable LAN IP instead of a local container bridge.
func LANAddresses() []net.IP {
	preferred := preferredOutboundIPv4()
	var primary, virtual []net.IP
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		virt := isVirtualInterface(iface.Name)
		for _, a := range addrs {
			ipn, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipn.IP.To4()
			if ip4 == nil || ip4.IsLoopback() || ip4.IsLinkLocalUnicast() || ip4.IsMulticast() {
				continue
			}
			if preferred != nil && ip4.Equal(preferred) {
				primary = append([]net.IP{ip4}, primary...)
			} else if virt {
				virtual = append(virtual, ip4)
			} else {
				primary = append(primary, ip4)
			}
		}
	}
	return append(primary, virtual...)
}

// preferredOutboundIPv4 asks the kernel routing table which local IPv4 would
// be used for outbound traffic; UDP dial sends no packets on the wire.
func preferredOutboundIPv4() net.IP {
	conn, err := net.Dial("udp4", "1.1.1.1:80")
	if err != nil {
		return nil
	}
	defer conn.Close()
	if addr, ok := conn.LocalAddr().(*net.UDPAddr); ok {
		return addr.IP.To4()
	}
	return nil
}

func isVirtualInterface(name string) bool {
	n := strings.ToLower(name)
	for _, prefix := range []string{
		"docker", "br-", "veth", "virbr", "cni", "flannel", "podman",
		"tailscale", "wg", "tun", "tap", "vboxnet", "vmnet", "utun",
	} {
		if strings.HasPrefix(n, prefix) {
			return true
		}
	}
	return false
}
