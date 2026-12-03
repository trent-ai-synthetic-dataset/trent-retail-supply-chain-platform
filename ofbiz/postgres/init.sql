-- OFBiz expects three databases on the same server. The image only creates
-- the one named in POSTGRES_DB, so create the other two here on first boot.
CREATE DATABASE ofbizolap OWNER ofbiz;
CREATE DATABASE ofbiztenant OWNER ofbiz;
