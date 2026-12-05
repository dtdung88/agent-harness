## Stack: .NET
- Build/test: `dotnet build`, `dotnet test`. Enable `Nullable` and `TreatWarningsAsErrors` in new projects.
- Configuration: use `IOptions<T>` with environment variables or a secret store. **Never** put secrets in `appsettings*.json`; reading `appsettings.Production.json` is forbidden.
- Data access: EF Core or Dapper with parameters; no SQL string concatenation.
- Packages come only from the feeds in the project's `nuget.config`; never add new feeds.
- APIs: `[Authorize]` by default; public endpoints must opt in with an intentional `[AllowAnonymous]`.
