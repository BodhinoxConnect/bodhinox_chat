-- v2.1-a: validate the customer_payments -> whatsapp_pay_requests FK added NOT VALID in
-- 20270205400000_whatsapp_pay (the column is new and empty, so this is quick).
SET LOCAL lock_timeout = '5s';
ALTER TABLE customer_payments VALIDATE CONSTRAINT customer_payments_whatsapp_pay_request_fkey;
