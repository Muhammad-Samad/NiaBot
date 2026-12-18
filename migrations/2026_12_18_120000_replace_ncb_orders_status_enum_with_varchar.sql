-- ============================================================
-- ncb_orders.status: ENUM -> VARCHAR(20)
--
-- ENUM columns are not allowed in the shared database (they break Magento's
-- live deployments). Same values as before: pending | confirmed | cancelled.
-- Existing rows keep their value. Safe to run more than once.
-- ============================================================

ALTER TABLE ncb_orders
    MODIFY status VARCHAR(20) NOT NULL DEFAULT 'pending';
