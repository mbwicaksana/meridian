const forbidden = /\/(?:executor|dlmm|relay|wallet|index)\.js$/;

export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  if (forbidden.test(new URL(resolved.url).pathname)) {
    throw new Error(`forbidden risk-report import: ${resolved.url}`);
  }
  return resolved;
}
