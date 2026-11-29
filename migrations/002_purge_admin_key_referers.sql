-- One-off migration: remove analytics rows whose referer carried the admin
-- key. The old admin UI put ?key=... in its URL, so clicking a short link
-- from the admin panel stored the key in analytics.referer.
-- Rotate ADMIN_KEY as well: this does not remove copies in logs or backups.

DELETE FROM analytics WHERE referer LIKE '%key=%';
