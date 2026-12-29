# Run Frac yourself

You need Docker, Node 22 and pnpm 9.

```bash
git clone https://github.com/EmptySpacesAI/frac.git && cd frac

# Postgres, with the two roles Frac uses: one owns the tables, the app connects as the other
docker run -d --name books-pg -p 127.0.0.1:55432:5432 \
  -e POSTGRES_USER=books -e POSTGRES_PASSWORD=books -e POSTGRES_DB=rebase_books postgres:16-alpine
until docker exec books-pg pg_isready -q -h localhost -U books; do sleep 1; done
docker exec books-pg psql -U books -d rebase_books \
  -c "CREATE ROLE books_app LOGIN PASSWORD 'books_app'" \
  -c "GRANT USAGE ON SCHEMA public TO books_app" \
  -c "ALTER DEFAULT PRIVILEGES FOR ROLE books IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO books_app" \
  -c "ALTER DATABASE rebase_books SET frac.disposable = 'on'"   # yours to wipe: DEV_AUTH_BYPASS below asks for it

# The app
cp .env.example .env
echo 'DEV_AUTH_BYPASS=1' >> .env
echo "BETTER_AUTH_SECRET=\"$(openssl rand -base64 32)\"" >> .env
echo "BOOKS_DATA_KEY=\"$(openssl rand -base64 32)\"" >> .env
pnpm install
pnpm exec prisma migrate deploy
pnpm workspace create acme "Acme Inc" you@example.com
pnpm dev
```

Open [localhost:4500](http://localhost:4500), and Acme's empty books are there.
`DEV_AUTH_BYPASS` skips sign-in, and only your own machine can reach the app.
`BOOKS_DATA_KEY` encrypts bank credentials, so keep a copy.

- To put it on a server, with real sign-in, read [Deploying](deploying.md). Don't set
  `frac.disposable` on a database that holds real books.
- To work on the code and run its checks, read [Development](development.md).
- To connect an AI assistant to your own copy, read [AI access](mcp.md), with your address
  in place of `my.usefrac.app`.
