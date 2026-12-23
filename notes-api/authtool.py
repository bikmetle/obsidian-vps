#!/usr/bin/env python3
"""Create / replace the login file read by notes-api (NOTES_AUTH_FILE): user + scrypt hash of the password + a random
session key. Never stores the password. Changing the password logs every browser out.

usage: python3 notes-api/authtool.py OUTFILE            (user and password come from NOTES_WEB_USER / NOTES_WEB_PASSWORD,
                                                          else you are asked; the password is never taken from argv)

       python3 notes-api/authtool.py OUTFILE --scoped FOLDER
           Add (or replace) an extra user that can only read files inside FOLDER of the vault (e.g. Projects/courier), and
           create / update / move .md notes there if FOLDER is inside the server's WRITE_DIR; no delete, no share links, no web viewer. OUTFILE must already exist (main user).
           Name and password come from NOTES_SCOPED_USER / NOTES_SCOPED_PASSWORD (else asked). Only that user is logged
           out when its password changes; the main user's sessions are untouched.
"""
import getpass, importlib.util, json, os, secrets, sys

spec = importlib.util.spec_from_file_location("server", os.path.join(os.path.dirname(os.path.abspath(__file__)), "server.py"))
server = importlib.util.module_from_spec(spec); spec.loader.exec_module(server)


def write(out, data):
    fd = os.open(out + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(data, f)
    os.replace(out + ".tmp", out)
    print("wrote", out)


def add_scoped(out, folder):
    try:
        with open(out) as f:
            data = json.load(f)
    except (OSError, ValueError):
        sys.exit("OUTFILE must be the existing auth file of the main user")
    user = os.environ.get("NOTES_SCOPED_USER") or input("scoped username: ").strip()
    password = os.environ.get("NOTES_SCOPED_PASSWORD") or getpass.getpass("scoped password: ")
    if not user or len(password) < 12:
        sys.exit("need a username and a password of at least 12 characters")
    if user == data["user"]:
        sys.exit("that name is the main user's")
    try:
        server.split_rel(folder)
    except server.ApiError:
        sys.exit("invalid folder")
    salt = secrets.token_hex(16)
    old = next((u for u in data.get("scoped", []) if u["user"] == user), None)
    rec = {"id": old["id"] if old else secrets.token_hex(4), "user": user, "salt": salt,
           "hash": server.password_hash(password, salt), "scope": folder}
    data["scoped"] = [u for u in data.get("scoped", []) if u["user"] != user] + [rec]
    write(out, data)


def main():
    if len(sys.argv) == 4 and sys.argv[2] == "--scoped":
        return add_scoped(sys.argv[1], sys.argv[3].strip("/"))
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    out = sys.argv[1]
    user = os.environ.get("NOTES_WEB_USER") or input("username: ").strip()
    password = os.environ.get("NOTES_WEB_PASSWORD") or getpass.getpass("password: ")
    if not user or len(password) < 8:
        sys.exit("need a username and a password of at least 8 characters")
    salt = secrets.token_hex(16)
    data = {"user": user, "salt": salt, "hash": server.password_hash(password, salt), "session_key": secrets.token_hex(32)}
    try:                                   # keep the scoped users when the main user is re-created
        with open(out) as f:
            data["scoped"] = [u for u in json.load(f).get("scoped", []) if u["user"] != user]
    except (OSError, ValueError, AttributeError):
        pass
    write(out, data)


if __name__ == "__main__":
    main()
