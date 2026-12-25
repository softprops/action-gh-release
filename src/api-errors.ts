type UnknownRecord = Record<string, unknown>;

export const asRecord = (value: unknown): UnknownRecord | undefined =>
  typeof value === 'object' && value !== null ? (value as UnknownRecord) : undefined;

export const getErrorStatus = (error: unknown): number | undefined => {
  const errorRecord = asRecord(error);
  if (typeof errorRecord?.status === 'number') {
    return errorRecord.status;
  }

  const response = asRecord(errorRecord?.response);
  return typeof response?.status === 'number' ? response.status : undefined;
};

export const getResponseData = (error: unknown): UnknownRecord | undefined => {
  const response = asRecord(asRecord(error)?.response);
  return asRecord(response?.data);
};

export const getErrorMessage = (error: unknown): string | undefined => {
  const message = asRecord(error)?.message;
  return typeof message === 'string' ? message : undefined;
};

// GitHub also answers 403 when a rate limit is exceeded, sometimes without the headers.
export const isRateLimited = (error: unknown): boolean => {
  const status = getErrorStatus(error);
  if (status === 429) return true;
  if (status !== 403) return false;
  const headers = asRecord(asRecord(asRecord(error)?.response)?.headers);
  return (
    headers?.['retry-after'] !== undefined ||
    headers?.['x-ratelimit-remaining'] === '0' ||
    /rate limit/i.test(getErrorMessage(error) ?? '')
  );
};

export const getValidationErrors = (error: unknown): unknown[] => {
  const errors = getResponseData(error)?.errors;
  return Array.isArray(errors) ? errors : [];
};

export const hasValidationErrorCode = (error: unknown, code: string): boolean =>
  asRecord(getValidationErrors(error)[0])?.code === code;
