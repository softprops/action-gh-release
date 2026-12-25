import { expect, it } from 'vitest';
import { planCreation, planUpdate } from '../src/metadata';
import type { Config } from '../src/util';

const config: Config = {
  github_token: '',
  github_ref: '',
  github_repository: 'a/b',
  input_make_latest: undefined,
};
const existing = {
  tag_name: 'v1',
  name: null,
  body: 'old',
  target_commitish: 'historic',
  prerelease: true,
};

it('applies title and draft defaults only on creation', () => {
  expect(planCreation(config, 'v1', undefined)).toMatchObject({ name: 'v1', draft: true });
  expect(planCreation({ ...config, input_prerelease: true }, 'v1', undefined).draft).toBe(false);
  expect(planUpdate({ ...config, input_draft: false }, 'v1', undefined, existing)).toBeUndefined();
  expect(
    planUpdate({ ...config, input_prerelease: false }, 'v1', undefined, existing),
  ).toMatchObject({
    name: undefined,
    prerelease: false,
    target_commitish: 'historic',
  });
  expect(
    planUpdate({ ...config, input_draft: true, input_name: 'new' }, 'v1', undefined, existing),
  ).not.toHaveProperty('draft');
});

it.each([
  [false, false, 'text', 'text'],
  [true, false, undefined, ''],
  [true, true, undefined, 'old'],
  [true, true, 'text', 'old\ntext'],
] as const)('plans generate=%s append=%s with %s', (generate, append, body, expected) => {
  const update = planUpdate(
    { ...config, input_generate_release_notes: generate, input_append_body: append },
    'v1',
    body,
    existing,
  );
  expect(update?.body).toBe(expected);
});
