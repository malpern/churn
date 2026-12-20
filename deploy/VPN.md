# VPN health on Linux

Install the optional systemd drop-in from `deploy/systemd/churn.service.d/30-retry.conf` under the same unit directory in `/etc/systemd/system` and reload systemd. Startup failures retry after 90 seconds, with three starts allowed per 30 minutes. An operator stop stays stopped. The NAS mount dependency has a separate guard.

Keep the installed CLI and torrent scripts on the same revision. Both the startup gate and the live probe use `vpn-lib.sh`. The default public IPv4 lookup falls back to ipify if ipinfo is unavailable. An explicit VPN_CHECK_URL remains authoritative. All isolation checks still apply.

The dashboard polls the VPN status agent every two minutes when APNs is configured. One failed isolation check or two consecutive unverified readings trigger a push. Only paired Churn Home phones and computers with registered tokens qualify. The server records accepted alerts per token digest in vpn-alerts.json, retries rejected deliveries and sends a recovery only after a fresh green result. The dashboard log reports eligible device counts. An outage of the dashboard itself requires independent service monitoring.

For a local check, inspect churn.service and the dashboard log, then use the VPN status page. Do not disable the tunnel or firewall to test delivery.
