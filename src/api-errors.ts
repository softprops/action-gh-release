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

export const getRequestUrl = (error: unknown): string | undefined => {
  const request = asRecord(asRecord(error)?.request);
  return typeof request?.url === 'string' ? request.url : undefined;
};

export const getValidationErrors = (error: unknown): unknown[] => {
  const errors = getResponseData(error)?.errors;
  return Array.isArray(errors) ? errors : [];
};

export const hasValidationErrorCode = (error: unknown, code: string): boolean =>
  asRecord(getValidationErrors(error)[0])?.code === code;
