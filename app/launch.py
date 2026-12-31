"""MicroClass Studio local launcher (Python 3, standard library only)."""
import http.server
import socketserver
import socket
import webbrowser
import threading
import os

os.chdir(os.path.dirname(os.path.abspath(__file__)))


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def free_port():
    s = socket.socket()
    s.bind(('127.0.0.1', 0))
    port = s.getsockname()[1]
    s.close()
    return port


def lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(('8.8.8.8', 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return '127.0.0.1'


port = free_port()
ip = lan_ip()
socketserver.TCPServer.allow_reuse_address = True
httpd = socketserver.TCPServer(('0.0.0.0', port), QuietHandler)
print('=' * 56)
print('  MicroClass Studio  is running')
print('  PC browser : http://127.0.0.1:%d' % port)
print('  Phone      : http://%s:%d   (same WiFi)' % (ip, port))
print('  Keep this window open. Press Ctrl+C to stop.')
print('=' * 56)
threading.Timer(0.8, lambda: webbrowser.open('http://127.0.0.1:%d' % port)).start()
try:
    httpd.serve_forever()
except KeyboardInterrupt:
    pass
