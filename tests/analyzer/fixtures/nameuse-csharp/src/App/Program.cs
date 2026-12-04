using Acme.Util;
using static Acme.Util.Maths;
namespace Acme;
public static class Program
{
    public static void Main(string[] args)
    {
        new Service().Run();
        Strings.Trim(" ");
        Square(2);
        IShape s = new Circle();
        s.Area();
        new Child().Go();
        var o = new Options { Level = 1 };
        new Split();
        NotNull(args);
        var vm = new ViewModel();
        var text = "Pad BaseDead";
    }
}
