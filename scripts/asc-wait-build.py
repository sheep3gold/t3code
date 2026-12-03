#!/usr/bin/env python3
"""Wait until App Store Connect lists the build inside the given ipa.

altool's output and exit code are no evidence of an upload: it can exit 0 without
printing UPLOAD SUCCEEDED while ASC did receive the package, and a rejected
duplicate (-19232) also prints "No errors" and exits 0. ASC's build list lags a
few minutes behind the upload, so poll filter[version] until the deadline.

usage: asc-wait-build.py <ipa> [timeout-seconds=600]
Exit 0 once ASC lists the build (its processing state is printed), 1 otherwise.
"""
import json
import os
import plistlib
import sys
import time
import urllib.parse
import urllib.request
import zipfile

KEY_ID = os.environ.get("ASC_KEY_ID", "L5B22BWV65")
ISSUER = os.environ.get("ASC_ISSUER_ID", "9530561c-e298-4fd3-8996-83ac712300bb")
KEY_PATH = os.environ.get(
    "ASC_KEY_PATH",
    os.path.expanduser("~/.appstoreconnect/private_keys/AuthKey_L5B22BWV65.p8"),
)
APP_ID = os.environ.get("ASC_APP_ID", "6831013532")
API = "https://api.appstoreconnect.apple.com/v1/builds"


def jwt() -> str:
    import base64
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

    def b64u(raw: bytes) -> str:
        return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()

    key = serialization.load_pem_private_key(open(KEY_PATH, "rb").read(), password=None)
    header = b64u(json.dumps({"alg": "ES256", "kid": KEY_ID, "typ": "JWT"}).encode())
    payload = b64u(json.dumps({"iss": ISSUER, "exp": int(time.time()) + 600, "aud": "appstoreconnect-v1"}).encode())
    signing_input = f"{header}.{payload}".encode()
    r, s = decode_dss_signature(key.sign(signing_input, ec.ECDSA(hashes.SHA256())))
    return f"{header}.{payload}.{b64u(r.to_bytes(32, 'big') + s.to_bytes(32, 'big'))}"


def build_version(ipa: str) -> str:
    with zipfile.ZipFile(ipa) as archive:
        entry = next(
            name
            for name in archive.namelist()
            if name.startswith("Payload/") and name.endswith(".app/Info.plist") and name.count("/") == 2
        )
        return plistlib.loads(archive.read(entry))["CFBundleVersion"]


def listed(version: str) -> list:
    query = urllib.parse.urlencode({"filter[app]": APP_ID, "filter[version]": version})
    request = urllib.request.Request(f"{API}?{query}", headers={"Authorization": f"Bearer {jwt()}"})
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response).get("data", [])


def main(argv: list) -> int:
    ipa = argv[1]
    timeout = int(argv[2]) if len(argv) > 2 else 600
    try:
        version = build_version(ipa)
    except (OSError, KeyError, StopIteration, ValueError) as e:
        print(f"ASC: cannot read the build number from {ipa}: {type(e).__name__}: {e}", file=sys.stderr)
        return 1
    print(f"ASC: waiting up to {timeout}s for build {version} of app {APP_ID} to be listed", flush=True)
    deadline = time.time() + timeout
    error = ""
    while True:
        try:
            builds = listed(version)
        except (OSError, ValueError) as e:
            builds = []
            message = f"{type(e).__name__}: {e}"
            if message != error:
                error = message
                print(f"ASC: {message}", flush=True)
        if builds:
            state = builds[0].get("attributes", {}).get("processingState")
            print(f"ASC: build {version} listed, processingState={state}", flush=True)
            return 0
        if time.time() >= deadline:
            break
        time.sleep(15)
    tail = f" (last error: {error})" if error else ""
    print(f"ASC: build {version} is not listed after {timeout}s{tail}; check ASC before re-uploading {ipa}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
