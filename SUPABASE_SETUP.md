# Configurar Login e Sincronização Grátis (Supabase)

Este app sincroniza **livros (`.epub`), capas, progresso, marcadores, destaques, coleções, preferências e palavras salvas** entre iPhone, Mac e qualquer navegador usando o **Supabase Free Tier** (sem cartão de crédito: 500 MB de banco, 1 GB de Storage e 50.000 usuários/mês).

A sua **chave da API do Gemini** (`gemKey` / `gemModel`) **nunca** é enviada para a nuvem — ela permanece salva apenas no aparelho local.

---

## 1. Criar o projeto grátis no Supabase (2 min)
1. Acesse [https://supabase.com](https://supabase.com) e crie uma conta grátis.
2. Clique em **New project**.
3. Escolha um nome (ex.: `books-gemini`), uma senha forte para o banco e a região mais próxima (ex.: **South America (São Paulo)**).
4. Aguarde ~1 minuto até o projeto ficar pronto.

---

## 2. Criar tabelas, segurança (RLS) e Storage privado (1 min)
1. No menu lateral do Supabase, abra **SQL Editor** → **New query**.
2. Cole TODO o SQL abaixo e clique em **Run**:

```sql
-- Tabela de livros (metadados + progresso)
create table if not exists public.library_books (
  id text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null default '',
  author text not null default '',
  fraction double precision not null default 0,
  anchor jsonb,
  done boolean not null default false,
  done_at bigint,
  want_to_read boolean not null default false,
  collections jsonb not null default '[]'::jsonb,
  bookmarks jsonb not null default '[]'::jsonb,
  highlights jsonb not null default '[]'::jsonb,
  book_order integer,
  opened bigint,
  updated_at bigint not null default 0,
  deleted_at bigint,
  epub_path text,
  epub_size bigint,
  cover_path text,
  primary key (user_id, id)
);

create index if not exists idx_library_books_user_updated
  on public.library_books (user_id, updated_at desc);

alter table public.library_books enable row level security;

drop policy if exists "library_books_select_own" on public.library_books;
drop policy if exists "library_books_insert_own" on public.library_books;
drop policy if exists "library_books_update_own" on public.library_books;
drop policy if exists "library_books_delete_own" on public.library_books;

create policy "library_books_select_own" on public.library_books
  for select using (auth.uid() = user_id);
create policy "library_books_insert_own" on public.library_books
  for insert with check (auth.uid() = user_id);
create policy "library_books_update_own" on public.library_books
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "library_books_delete_own" on public.library_books
  for delete using (auth.uid() = user_id);

-- Tabela de preferências e palavras salvas (NUNCA inclui chave do Gemini)
create table if not exists public.user_state (
  user_id uuid primary key references auth.users (id) on delete cascade,
  prefs jsonb not null default '{}'::jsonb,
  words jsonb not null default '[]'::jsonb,
  updated_at bigint not null default 0
);

alter table public.user_state enable row level security;

drop policy if exists "user_state_select_own" on public.user_state;
drop policy if exists "user_state_insert_own" on public.user_state;
drop policy if exists "user_state_update_own" on public.user_state;
drop policy if exists "user_state_delete_own" on public.user_state;

create policy "user_state_select_own" on public.user_state
  for select using (auth.uid() = user_id);
create policy "user_state_insert_own" on public.user_state
  for insert with check (auth.uid() = user_id);
create policy "user_state_update_own" on public.user_state
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "user_state_delete_own" on public.user_state
  for delete using (auth.uid() = user_id);

-- Bucket privado para arquivos .epub e capas .jpg
insert into storage.buckets (id, name, public)
values ('library', 'library', false)
on conflict (id) do nothing;

drop policy if exists "library_storage_select_own" on storage.objects;
drop policy if exists "library_storage_insert_own" on storage.objects;
drop policy if exists "library_storage_update_own" on storage.objects;
drop policy if exists "library_storage_delete_own" on storage.objects;

create policy "library_storage_select_own" on storage.objects
  for select using (
    bucket_id = 'library'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

create policy "library_storage_insert_own" on storage.objects
  for insert with check (
    bucket_id = 'library'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

create policy "library_storage_update_own" on storage.objects
  for update using (
    bucket_id = 'library'
    and (storage.foldername(name))[1] = auth.uid()::text
  ) with check (
    bucket_id = 'library'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

create policy "library_storage_delete_own" on storage.objects
  for delete using (
    bucket_id = 'library'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

grant select, insert, update, delete
  on public.library_books, public.user_state to authenticated;

-- Função leve de keep-alive (sem dar GRANT de tabelas para anon)
create or replace function public.keepalive()
returns boolean
language sql
security invoker
set search_path = ''
as $$
  select true;
$$;

revoke all on function public.keepalive() from public;
grant execute on function public.keepalive() to anon, authenticated;
```

---

## 3. Pegar a URL e a Publishable / Anon Key (1 min)
1. No Supabase, vá em **Project Settings** → **API Keys** (ou **API**).
2. Copie:
   - **Project URL** (ex.: `https://xxxxxxxx.supabase.co`)
   - **Publishable key** (`sb_publishable_...`) ou **anon public key** (`eyJ...`)
3. Escolha uma das duas opções:
   - **No código (recomendado para todos os seus aparelhos):** cole em `SUPABASE_CONFIG` no `index.html`:
     ```js
     const SUPABASE_CONFIG = { url: 'https://xxxxxxxx.supabase.co', anonKey: 'sua-chave-publica' }
     ```
     Depois publique com `publicar.command` (ou `git push`).
   - **Testar direto no app:** abra o menu **`•••` → Conta e Sincronização**, cole os dois campos e toque em **Salvar Configuração**.

> A **Publishable / Anon Key** é segura para ficar no front-end porque todas as tabelas e arquivos estão protegidos por **RLS** (`auth.uid() = user_id`). Nunca coloque a `service_role` / `secret` key no app!

---

## 4. Dica: entrar sem precisar confirmar e-mail
Se quiser criar a conta e entrar imediatamente (sem clicar em link de confirmação):
1. No Supabase, abra **Authentication** → **Sign In / Providers** → **Email**.
2. Desligue a opção **Confirm email**.
3. Clique em **Save**.

---

## 5. Keep-alive automático (evitar pausa após 7 dias sem uso)
O plano grátis do Supabase pausa o projeto após 7 dias sem atividade. O arquivo `.github/workflows/keepalive.yml` já está pronto no repositório para pingar o projeto a cada 4 dias.

Para ativá-lo:
1. No GitHub, abra seu repositório → **Settings** → **Secrets and variables** → **Actions**.
2. Clique em **New repository secret** e crie dois segredos:
   - `SUPABASE_URL`: sua **Project URL** (sem barra no final)
   - `SUPABASE_ANON_KEY`: sua **Publishable / Anon Key**
3. Pronto! Enquanto os segredos não forem criados, o workflow sai com sucesso (código `0`) e não deixa o Actions vermelho.

---

## Limites úteis
- Arquivos `.epub` maiores que **50 MB** ficam apenas no aparelho local (com aviso no status de sincronização).
- Livros enviados por outro aparelho aparecem na Biblioteca com um ícone discreto de nuvem e são baixados automaticamente ao abrir ou compartilhar.
