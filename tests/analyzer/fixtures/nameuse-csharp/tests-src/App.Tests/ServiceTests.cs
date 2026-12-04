namespace Acme.Tests;
public class ServiceTests
{
    [Fact] public void Runs() { new Acme.Service().OnlyTests(); }
    public void TestHelper() {}
}
