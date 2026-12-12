"""Disposable loopback API, PostgreSQL database, LiveKit and built web client.

Requires backend dependencies, a local PostgreSQL role with CREATEDB, a built
frontend and a LiveKit binary. Never reads deployment credentials.
"""
import argparse
import base64
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.conninfo import conninfo_to_dict, make_conninfo
from cryptography.fernet import Fernet
from sqlalchemy import URL


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--livekit', required=True, type=Path)
    args = parser.parse_args()
    binary = args.livekit.resolve(strict=True)
    root = Path(__file__).resolve().parents[1]
    directory = root / 'frontend/dist/frontend/browser'
    if not (directory / 'index.html').is_file():
        raise SystemExit('Build frontend before starting the test stack')
    try:
        connection = conninfo_to_dict(os.environ.get(
            'KVA_TEST_PG_DSN', 'host=127.0.0.1 port=55439 user=postgres dbname=postgres'))
    except psycopg.Error:
        raise SystemExit('Invalid local KVA_TEST_PG_DSN') from None
    if connection.get('host') not in ('127.0.0.1', 'localhost') or any(
            key not in ('host', 'port', 'user', 'password', 'dbname') for key in connection):
        raise SystemExit('KVA_TEST_PG_DSN must describe one loopback PostgreSQL instance')
    connection['dbname'] = 'postgres'
    connection['connect_timeout'] = '5'
    for port in (4207, 8027, 7895, 7896):
        with socket.socket() as probe:
            probe.settimeout(1)
            if probe.connect_ex(('127.0.0.1', port)) == 0:
                raise SystemExit(f'Local test port {port} is already occupied')
    stage = root / '.local/call-load-stack'
    stage.mkdir(parents=True, exist_ok=True)
    lock = stage / 'runner.lock'
    with lock.open('x') as file:
        file.write(str(os.getpid()))
    stop_file = stage / 'stop'
    keyfile = stage / 'keyring.json'
    config = stage / 'livekit.yaml'
    fixture = stage / 'fixture.json'
    name = 'test_secret_e2e_' + uuid4().hex[:12]
    children = []
    database = False
    http = None
    stopped = threading.Event()
    signal.signal(signal.SIGINT, lambda *_: stopped.set())
    signal.signal(signal.SIGTERM, lambda *_: stopped.set())
    try:
        stop_file.unlink(missing_ok=True)
        key_id = uuid4().hex
        keyfile.write_text(json.dumps({
            'active': key_id, 'keys': {key_id: base64.b64encode(os.urandom(32)).decode()}}), encoding='utf-8')
        secret = secrets.token_hex(32)
        db_url = URL.create('postgresql+psycopg', username=connection.get('user'),
                            password=connection.get('password'), host=connection['host'],
                            port=int(connection.get('port', 5432)), database=name)
        env = dict(os.environ, TESCORD_ENVIRONMENT='development', TESCORD_DEBUG='false',
            TESCORD_SEED_DEMO_DATA='false', TESCORD_RATE_LIMITS_ENABLED='false', TESCORD_REDIS_URL='',
            TESCORD_SECRET_KEY=secrets.token_hex(32), TESCORD_AUTH_ENCRYPTION_KEY=Fernet.generate_key().decode(),
            TESCORD_SMTP_HOST='127.0.0.1', TESCORD_SMTP_PORT='25259', TESCORD_SMTP_SECURITY='plain',
            TESCORD_SMTP_FROM='test@example.test', TESCORD_SMTP_USERNAME='', TESCORD_SMTP_PASSWORD='',
            TESCORD_TURN_URLS='[]', TESCORD_TURN_SHARED_SECRET='', TESCORD_PUSH_VAPID_PUBLIC_KEY='',
            TESCORD_PUSH_VAPID_PRIVATE_KEY_PATH='', TESCORD_PUSH_VAPID_SUBJECT='',
            TESCORD_DATABASE_URL=db_url.render_as_string(hide_password=False),
            TESCORD_UPLOADS_DIR=str(stage / 'storage/uploads'), TESCORD_DATA_KEYRING_PATH=str(keyfile),
            TESCORD_DATA_ENCRYPTION_REQUIRED='true', TESCORD_SECRET_CHATS_ENABLED='true', TESCORD_MEDIA_ENCRYPTION_ENABLED='true',
            TESCORD_CORS_ORIGINS='["http://127.0.0.1:4207"]',
            TESCORD_LIVEKIT_URL='ws://127.0.0.1:7895', TESCORD_LIVEKIT_INTERNAL_URL='http://127.0.0.1:7895',
            TESCORD_LIVEKIT_API_KEY='localtest', TESCORD_LIVEKIT_API_SECRET=secret)
        os.environ.update(env)
        with psycopg.connect(make_conninfo(**connection), autocommit=True) as db:
            db.execute(sql.SQL('CREATE DATABASE {}').format(sql.Identifier(name)))
            database = True
        with (stage / 'migration.log').open('w', encoding='utf-8') as log:
            subprocess.run([sys.executable, '-m', 'alembic', 'upgrade', 'head'],
                cwd=root / 'backend', env=env, stdout=log, stderr=log, check=True)
        sys.path.insert(0, str(root / 'backend'))
        from app.db.models import User, FriendRequest, FriendRequestStatus
        from app.db.session import SessionLocal, engine
        from app.core.security import hash_password
        with SessionLocal() as db:
            users = []
            for label in ('Alice', 'Bob', 'Carol'):
                user = User(public_id=20000 + len(users), username=label, email=label.lower() + '@secret-e2e.test',
                    password_hash=hash_password('local-test-only-password'), email_verified_at=datetime.now(timezone.utc))
                db.add(user)
                db.flush()
                users.append(user)
            db.add(FriendRequest(requester_user_id=users[0].id, target_user_id=users[1].id,
                                 status=FriendRequestStatus.ACCEPTED))
            db.commit()
            fixture.write_text(json.dumps({'database': name, 'users': [
                {'id': str(user.id), 'email': user.email} for user in users]}), encoding='utf-8')
        engine.dispose()
        config.write_text('port: 7895\nbind_addresses: ["127.0.0.1"]\nrtc:\n'
            '  tcp_port: 7896\n  udp_port: 7897\n  enable_loopback_candidate: true\n'
            '  use_external_ip: false\n  node_ip: 127.0.0.1\nkeys:\n  localtest: ' + secret + '\n', encoding='utf-8')
        for label, command in [
                ('livekit', [str(binary), '--config', str(config)]),
                ('api', [sys.executable, '-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', '8027', '--log-level', 'warning'])]:
            with (stage / f'{label}.log').open('w', encoding='utf-8') as log:
                children.append(subprocess.Popen(command, cwd=root / 'backend', env=env,
                    stdout=log, stderr=log, creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0))

        class Handler(SimpleHTTPRequestHandler):
            def __init__(self, *values, **kwargs):
                super().__init__(*values, directory=str(directory), **kwargs)

            def log_message(self, *_):
                pass

            def do_GET(self):
                route = self.path.split('?')[0]
                if route == '/runtime-config.js':
                    data = b'window.__TESCORD_RUNTIME_CONFIG__={apiBaseUrl:"http://127.0.0.1:8027",wsBaseUrl:"ws://127.0.0.1:8027",sfuUrl:"ws://127.0.0.1:7895"};'
                    self.send_response(200)
                    self.send_header('Content-Type', 'text/javascript')
                    self.end_headers()
                    self.wfile.write(data)
                    return
                if route.startswith(('/my-room', '/room/', '/login', '/workspace', '/channels/')):
                    self.path = '/index.html'
                super().do_GET()

        class Server(ThreadingHTTPServer):
            request_queue_size = 128
            daemon_threads = True

        http = Server(('127.0.0.1', 4207), Handler)
        threading.Thread(target=http.serve_forever, daemon=True).start()
        for _ in range(60):
            if stopped.is_set() or any(child.poll() is not None for child in children):
                raise RuntimeError('Test stack stopped during startup')
            try:
                urllib.request.urlopen('http://127.0.0.1:8027/api/health', timeout=1).close()
                break
            except OSError:
                time.sleep(1)
        else:
            raise RuntimeError('Test API not ready')
        print('READY: disposable API 8027 / SPA 4207 / media 7895; fixture: .local/call-load-stack/fixture.json', flush=True)
        while not stopped.wait(1) and not stop_file.exists():
            if any(child.poll() is not None for child in children):
                raise RuntimeError('A test service exited; see private stack logs')
    finally:
        if http:
            http.shutdown()
            http.server_close()
        for child in children:
            if child.poll() is None:
                child.terminate()
            try:
                child.wait(timeout=20)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait(timeout=5)
        try:
            if database:
                with psycopg.connect(make_conninfo(**connection), autocommit=True) as db:
                    db.execute(sql.SQL('DROP DATABASE {} WITH (FORCE)').format(sql.Identifier(name)))
        finally:
            for private in (keyfile, config, fixture, lock):
                private.unlink(missing_ok=True)
        print('Test services stopped; disposable database and temporary keys removed', flush=True)


if __name__ == '__main__':
    main()
