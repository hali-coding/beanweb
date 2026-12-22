##
# beanweb.halicode.com -- BeanWeb prod (hali-coding/beanweb), on sysweb1.
#
# Installed by hand as /etc/nginx/sites-available/beanweb.halicode.com
# (see deploy/README.md).
# The shared parts live on the host, in snippets/: https.conf (443 + http2 +
# Let's Encrypt), cloudflare.conf (real IP + Cloudflare-only origin lock),
# static-spa.conf and proxy.conf. Port 80 is the host's catch-all.
##

server {
	server_name beanweb.halicode.com;
	include snippets/https.conf;

	ssl_certificate /etc/letsencrypt/live/beanweb/fullchain.pem;
	ssl_certificate_key /etc/letsencrypt/live/beanweb/privkey.pem;

	include snippets/cloudflare.conf;
	access_log /var/log/nginx/beanweb.access.log vhost;
	error_log /var/log/nginx/beanweb.error.log;

	root /var/www/beanweb;
	# snippets/static-spa.conf written out, for one header of our own: nginx
	# drops a server's add_header in a location that has another.
	index index.html;
	location /assets/ {
		add_header Cache-Control "public, max-age=31536000, immutable";
		try_files $uri =404;
	}
	location = /index.html {
		add_header Cache-Control "no-cache";
		# Where the page, and every package in it, may connect at all.
		# lib/packages/connections.ts says why each is there.
		add_header Connection-Allowlist '(response-origin "https://api.anthropic.com" "https://github.com"); redirects=allow' always;
	}
	location / {
		try_files $uri $uri/ /index.html;
	}

	# Coffee Shop backend (Docker, compose project beanweb-coffeeshop)
	location /api/coffeeshop {
		proxy_pass http://127.0.0.1:8080;
		include snippets/proxy.conf;
	}
}
