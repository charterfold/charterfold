export function defaultImageRecipe(runtime: {
  adapter: string;
  image?: { recipe?: string };
}): string {
  return (
    runtime.image?.recipe ?? (runtime.adapter === "orca" ? "orca-runtime" : "example-runtime")
  );
}
