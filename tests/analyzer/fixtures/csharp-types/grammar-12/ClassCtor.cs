using App.Models;
using Microsoft.Extensions.Options;

namespace App.Services;

public class Repo(Db db, IOptions<Opts> options) : Base
{
    private readonly Db _db = db;
}
