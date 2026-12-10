package signal

import (
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"
)

// MaxNameRunes bounds a display name: roomy enough for "Notebook do escritório",
// short enough to fit a peer card without truncation.
const MaxNameRunes = 24

var adjectives = []string{
	"Amber", "Azure", "Bold", "Brave", "Bright", "Calm", "Clever", "Coral",
	"Cosmic", "Crimson", "Daring", "Dapper", "Eager", "Electric", "Emerald",
	"Fierce", "Gentle", "Golden", "Happy", "Indigo", "Jade", "Jolly", "Keen",
	"Lively", "Lucky", "Lunar", "Mellow", "Mighty", "Nimble", "Noble",
	"Opal", "Plucky", "Quick", "Quiet", "Radiant", "Rapid", "Royal", "Ruby",
	"Sapphire", "Scarlet", "Silent", "Silver", "Solar", "Sunny", "Swift",
	"Teal", "Tidy", "Velvet", "Vivid", "Witty", "Zesty",
}

var animals = []string{
	"Alpaca", "Badger", "Beaver", "Bison", "Bobcat", "Cheetah", "Condor",
	"Coyote", "Crane", "Dolphin", "Falcon", "Ferret", "Finch", "Fox",
	"Gazelle", "Gecko", "Heron", "Ibex", "Jaguar", "Kestrel", "Koala",
	"Lemur", "Lynx", "Macaw", "Marmot", "Marten", "Mongoose", "Narwhal",
	"Ocelot", "Orca", "Osprey", "Otter", "Owl", "Panda", "Panther",
	"Pelican", "Penguin", "Puffin", "Quokka", "Rabbit", "Raccoon", "Raven",
	"Seal", "Sparrow", "Stoat", "Swan", "Tiger", "Toucan", "Walrus", "Wren",
}

// randomName returns a friendly "Adjective Animal" device name.
func randomName() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		// crypto/rand failing is unrecoverable in practice; fall back to a
		// fixed name rather than panicking the relay.
		return "Curious Capybara"
	}
	a := binary.LittleEndian.Uint32(b[0:4]) % uint32(len(adjectives))
	n := binary.LittleEndian.Uint32(b[4:8]) % uint32(len(animals))
	return fmt.Sprintf("%s %s", adjectives[a], animals[n])
}

// normalizeName cleans a user-supplied display name: outer whitespace is
// trimmed and internal runs collapse to single spaces. Control and format
// characters are rejected rather than stripped — zero-width and bidi marks
// would let one device render as a visual twin of another and slip past the
// uniqueness check. Reports false when nothing usable is left, the name is
// too long, or it is not valid UTF-8.
func normalizeName(name string) (string, bool) {
	if !utf8.ValidString(name) {
		return "", false
	}
	clean := strings.Join(strings.Fields(name), " ")
	if clean == "" || utf8.RuneCountInString(clean) > MaxNameRunes {
		return "", false
	}
	for _, r := range clean {
		if unicode.IsControl(r) || unicode.In(r, unicode.Cf) {
			return "", false
		}
	}
	return clean, true
}

// deviceKind roughly classifies a User-Agent for peer icons.
// Returns one of "phone", "tablet", "desktop".
func deviceKind(userAgent string) string {
	ua := strings.ToLower(userAgent)
	switch {
	case strings.Contains(ua, "ipad"),
		strings.Contains(ua, "tablet"),
		strings.Contains(ua, "android") && !strings.Contains(ua, "mobile"):
		return "tablet"
	case strings.Contains(ua, "iphone"),
		strings.Contains(ua, "ipod"),
		strings.Contains(ua, "android"),
		strings.Contains(ua, "mobile"):
		return "phone"
	default:
		return "desktop"
	}
}

// browserLabel extracts a short browser/OS label for the peer card.
func browserLabel(userAgent string) string {
	ua := strings.ToLower(userAgent)
	var browser string
	switch {
	case strings.Contains(ua, "edg/") || strings.Contains(ua, "edga/") || strings.Contains(ua, "edgios/"):
		browser = "Edge"
	case strings.Contains(ua, "firefox/") || strings.Contains(ua, "fxios/"):
		browser = "Firefox"
	case strings.Contains(ua, "chrome/") || strings.Contains(ua, "crios/"):
		browser = "Chrome"
	case strings.Contains(ua, "safari/"):
		browser = "Safari"
	default:
		browser = "Browser"
	}
	var os string
	switch {
	case strings.Contains(ua, "iphone"), strings.Contains(ua, "ipad"), strings.Contains(ua, "ipod"):
		os = "iOS"
	case strings.Contains(ua, "android"):
		os = "Android"
	case strings.Contains(ua, "mac os"):
		os = "macOS"
	case strings.Contains(ua, "windows"):
		os = "Windows"
	case strings.Contains(ua, "linux"):
		os = "Linux"
	}
	if os == "" {
		return browser
	}
	return browser + " · " + os
}
