// A create rejected by the database (here a UNIQUE violation on
// editions.isbn) must keep the operator on the form with their input and a
// readable message. The server action returns `fail(409, { form })`.
//
// SvelteKit 3 changed what an enhanced form submission receives for a failed
// action: the response now carries the `fail()` status (409 here) instead of
// a 200 with the failure in the body. This spec pins both sides of that
// contract: the status the browser sees, and that the enhanced form still
// re-renders the message and the user's values instead of navigating away or
// discarding them. A plain (non-enhanced) form post also gets a 409 page with
// the message and the values, so the spec also checks that the submission
// went through `use:enhance`: SvelteKit's enhance marks its request with
// `x-sveltekit-action: true` and gets JSON back, where a plain post gets HTML.
// The row is never created, so the fixture stays untouched.

import { expect, test } from '@playwright/test';

const TABLE = 'public.editions';
const BOOK = "The Handmaid's Tale";
// The id of BOOK in e2e/fixture.sql.
const BOOK_ID = '00000000-0000-0000-0000-000000000010';
// Seeded on another edition in e2e/fixture.sql; editions.isbn is UNIQUE.
const DUPLICATE_ISBN = '978-0385490818';

test('a create rejected by a UNIQUE constraint keeps the form, the input, and a message', async ({
  page,
}) => {
  await page.goto(`/tables/${TABLE}/new`);

  const book = page.getByRole('combobox', { name: 'Book Id' });
  await book.selectOption({ label: BOOK });
  await expect(book).toHaveValue(BOOK_ID);
  const isbn = page.getByRole('textbox', { name: 'Isbn' });
  await isbn.fill(DUPLICATE_ISBN);

  const responsePromise = page.waitForResponse(
    (r) =>
      r.request().method() === 'POST' &&
      new URL(r.url()).pathname === `/tables/${TABLE}/new`,
  );
  await page.getByRole('button', { name: 'Save' }).click();
  const response = await responsePromise;

  expect((await response.request().allHeaders())['x-sveltekit-action']).toBe('true');
  expect(response.headers()['content-type']).toContain('application/json');
  expect(response.status()).toBe(409);

  await expect(
    page.getByRole('alert').filter({ hasText: 'conflicts with an existing record' }),
  ).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(`/tables/${TABLE}/new`);
  await expect(isbn).toHaveValue(DUPLICATE_ISBN);
  await expect(book).toHaveValue(BOOK_ID);
});
