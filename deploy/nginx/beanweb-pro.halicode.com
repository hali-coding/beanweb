##
# beanweb-pro.halicode.com -- BeanWeb Pro (hali-coding/beanweb), on sysweb1.
#
# The multi-user edition: the same static app built with `--mode pro`, plus
# the Pro server (proserver/) for sign-in and each user's desktop.
# Installed by hand as /etc/nginx/sites-available/beanweb-pro.halicode.com
# (see deploy/README.md). The shared parts live on the host, in snippets/:
# https.conf, cloudflare.conf, static-spa.conf and proxy.conf. Port 80 is the
# host's catch-all.
##

server {
	server_name beanweb-pro.halicode.com;
	include snippets/https.conf;

	ssl_certificate /etc/letsencrypt/live/beanweb-pro/fullchain.pem;
	ssl_certificate_key /etc/letsencrypt/live/beanweb-pro/privkey.pem;

	include snippets/cloudflare.conf;
	access_log /var/log/nginx/beanweb-pro.access.log vhost;
	error_log /var/log/nginx/beanweb-pro.error.log;

	root /var/www/beanweb-pro;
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

	# Coffee Shop backend -- the same container the desktop edition's site
	# uses (compose project beanweb-coffeeshop); the catalogue is read-only and shared.
	location /api/coffeeshop {
		proxy_pass http://127.0.0.1:8080;
		include snippets/proxy.conf;
	}

	# Pro server (Docker, compose project beanweb-pro). A package payload is up to
	# 12 MiB on the wire; nginx's default 1 MiB body limit would refuse it.
	location /api/pro/ {
		client_max_body_size 16m;
		proxy_pass http://127.0.0.1:8085;
		include snippets/proxy.conf;
	}
}
