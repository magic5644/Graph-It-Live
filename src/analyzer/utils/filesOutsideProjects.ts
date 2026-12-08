/** C# files no project owns (#898), as `Spider.getFilesOutsideProjects()` reports them. */
export interface FilesOutsideProjects {
  count: number;
  examples: Array<{ file: string; reason: string }>;
}

/** The `filesOutsideProjects` field of an index status: absent (never 0) when no .NET project exists. */
export function filesOutsideProjectsField(report: FilesOutsideProjects | undefined): { filesOutsideProjects?: FilesOutsideProjects } {
  return report === undefined ? {} : { filesOutsideProjects: report };
}
