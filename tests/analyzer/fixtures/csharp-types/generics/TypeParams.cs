namespace A
{
    public class Holder<T> where T : User
    {
        T value;
        void M<U>(U u) { }
    }
}
