BEGIN;
INSERT INTO achievements(name,description,code) VALUES('Раф на кокосовом','Купить кофе клерку в офисе','coffee_for_clerk') ON CONFLICT(name) DO UPDATE SET code=excluded.code;
COMMIT;
