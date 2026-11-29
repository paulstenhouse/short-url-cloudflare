-- Migration: analytics privacy
-- The Worker no longer stores precise location or full visitor IPs.
-- Existing rows: drop latitude/longitude/postal_code and clear stored IPs
-- (they were full addresses; new rows store a salted hash or a /24 or /48
-- network instead). Strip query strings from stored referers.

ALTER TABLE analytics DROP COLUMN latitude;
ALTER TABLE analytics DROP COLUMN longitude;
ALTER TABLE analytics DROP COLUMN postal_code;

UPDATE analytics SET ip_address = NULL WHERE ip_address IS NOT NULL;

UPDATE analytics
SET referer = substr(referer, 1, instr(referer, '?') - 1)
WHERE instr(referer, '?') > 0;
