namespace NC
{
    public class Prop
    {
        public object User { get; set; }
        void M(object x) { x = User; this.User = x; }
    }
}
