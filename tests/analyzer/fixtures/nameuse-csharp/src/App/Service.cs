namespace Acme;
public class Service
{
    public int Counter;
    public string Name { get; set; }
    public event System.EventHandler Changed;
    public void Run() { Helper(); }
    public void DeadMethod() {}
    public void Helper() {}
    public void OnlyTests() {}
    public override string ToString() => "";
    public class Nested { public void Inner() {} }
    internal void NotExported() {}
}
