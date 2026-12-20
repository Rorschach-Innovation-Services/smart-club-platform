/**
 * Stand-in for the S3 HEAD the public registration submit runs on its ID document (security
 * plan Task 4.3). These suites have no S3, and the registrations they file reference objects
 * that were never uploaded, so the HEAD answers as if each one were a small file of the type
 * its extension names. Suites that test the HEAD itself install their own answer.
 */
export async function acceptAnyUpload(
  objectKey: string,
): Promise<{ size: number; contentType: string }> {
  const ext = objectKey.split('.').pop();
  const contentType =
    ext === 'jpg' ? 'image/jpeg' : ext === 'png' ? 'image/png' : 'application/pdf';
  return { size: 100, contentType };
}
